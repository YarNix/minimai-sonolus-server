import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { createActivity } from './admin/activity.js'
import { catalogSteps, catalogsDir, discardStaged, listApplied, readStaged } from './admin/catalogUpdate.js'
import { createAdminRouter } from './admin/http.js'
import { Cleanup, Jobs } from './admin/jobs.js'
import { Maintenance, catchUp } from './admin/maintenance.js'
import { parseSchedule, startSchedule } from './admin/schedule.js'
import { createCounters, scheduleDailyReport } from './admin/report.js'
import { MemorySessions } from './admin/sessions.js'
import { createStatus } from './admin/status.js'
import { loadCatalog } from './catalog/load.js'
import type { Catalog } from './catalog/schema.js'
import { createPublicBucket, createDrive, createStore, loadConfig } from './config.js'
import { simaiConverter } from './converter/index.js'
import { openConfiguredDatabase } from './db/index.js'
import { markInterrupted } from './db/activity.js'
import { hiddenSongs, recordLevels } from './db/levels.js'
import { loadPosts } from './db/posts.js'
import { loadLevelOverrides, loadOverrides } from './db/overrides.js'
import { loadResources, saveResource, setBucketObject } from './db/resources.js'
import { DbSessions } from './db/sessions.js'
import { createBuilders } from './files/builders.js'
import { toBackground } from './files/background.js'
import { toThumbnail } from './files/thumbnail.js'
import { createFfmpeg, hasFfmpeg } from './files/ffmpeg.js'
import { createPublisher } from './files/publish.js'
import { ResourceIndex } from './files/route.js'
import { SourceCache, readAll } from './files/sources.js'
import { objectName } from './files/keys.js'
import { RETENTION } from './db/retention.js'
import { runCleanup, summarizeCleanup } from './results/retention.js'
import { createApp } from './sonolus/server.js'
import { stopGracefully } from './stop.js'
import { refreshSongData } from './songdb/refresh.js'

const config = loadConfig()
const store = await createStore(config)
const sources = new SourceCache(store, createDrive(config))
const catalog = await loadCatalog(config.catalogPath)
if (!(await hasFfmpeg(config.ffmpeg)))
    console.warn(`ffmpeg not found (${config.ffmpeg}): set ffmpeg in config.json, or ogg tracks and previews fail to build`)
const maintenanceSchedule = config.maintenanceSchedule ? parseSchedule(config.maintenanceSchedule, 'admin.maintenanceSchedule') : undefined
const cleanupSchedule = config.cleanupSchedule ? parseSchedule(config.cleanupSchedule, 'admin.cleanupSchedule') : undefined

const db = await openConfiguredDatabase(config)
const dbError = (what: string) => (error: unknown) =>
    console.error(`database: ${what} failed:`, error instanceof Error ? error.message : error)
const resources = new ResourceIndex(db && ((entry) => void saveResource(db, entry).catch(dbError('saving a resource'))))
if (db) {
    resources.load(await loadResources(db))
    // The songs and levels of a catalog ingested before the database (or before this schema), recorded in the background.
    void recordLevels(db, catalog).catch(dbError('recording songs and levels'))
}
console.log(
    db
        ? `database: ${config.databaseUrl!.split(':')[0]}; results submitted, validation ${config.resultValidation === 'enforce' ? 'enforced' : 'logged only (resultValidation: log)'}`
        : 'no database (database.url): no result submits, sessions in memory',
)

// Files served are copied to the public bucket (R2); items then give their address there, and the old address
// redirects. Where a file is copied is kept in the database, so this needs one.
const bucket = createPublicBucket(config)
const publisher =
    bucket &&
    db &&
    createPublisher({
        store,
        bucket,
        record: async (kind, key, object) => {
            if (!(await setBucketObject(db, key, object))) return false
            resources.setBucketObject(kind, key, object)
            return true
        },
        onError: (error, object) =>
            console.error(`copying ${object} to the bucket failed:`, error instanceof Error ? error.message : error),
    })
if (bucket)
    console.log(
        publisher
            ? `bucket: files copied to ${bucket.publicUrl} when first served, and served from there`
            : 'bucket: not used without a database',
    )

// The activity log (nothing without a database), and the day's counts for its daily report.
const activity = createActivity(db)
const counters = createCounters()
// Runs a stop cut off (a maintenance or cleanup still running when the server last stopped) end as interrupted.
if (db) {
    const interrupted = await markInterrupted(db)
    if (interrupted) console.log(`activity: ${interrupted} runs the last stop cut off marked interrupted`)
}
/** The git commit the server runs: whole for `/healthz` (a deploy compares it), short for the status post and logs. */
const commit = (() => {
    try {
        return execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
        return undefined
    }
})()
const version = commit?.slice(0, 7)

const reloadCatalog = async () => {
    const next = JSON.parse(await readFile(config.catalogPath, 'utf8')) as Catalog
    reload(next)
    if (db) void recordLevels(db, next).catch(dbError('recording songs and levels'))
    return next.songs.length
}

// Maintenance (the catalog update's runs: song data, build, review, apply; staged, rolled back, one song again) and
// cleanup run on one queue, one at a time; a deploy drains it.
const jobs = new Jobs()
const catalogs = catalogsDir(config)
const maintenance = new Maintenance(
    catalogSteps({
        config,
        drive: () => createDrive(config),
        store,
        ...(db ? { db } : {}),
        served: () => served(),
        reload: (next) => reload(next),
        songData: async (log) => {
            if (config.driveRoot === undefined) return 'skipped: drive.root is not set, ingesting the songs.json there is'
            const report = await refreshSongData(config, createDrive(config), log)
            return `${report.rows} songs from ${report.folders} folders, ${report.unmatchedFolders.length} folders without a song, ${report.staleOverrides.length} stale overrides`
        },
        activity,
    }),
    { jobs, activity },
)

const cleanup =
    db &&
    new Cleanup(
        async () =>
            summarizeCleanup(
                await runCleanup({
                    db,
                    store,
                    bucket: bucket?.store,
                    catalog: () => served(),
                    retention: RETENTION,
                    log: (line) => console.log(line),
                    activity,
                }),
            ),
        { jobs, activity },
    )

// One ffmpeg for building files and processing admins' uploads, so they share its job limit.
const audio = createFfmpeg(config.ffmpeg)

// Admins: admin.userIds, and the players given a role in the database (read with each session, so a role given or
// taken away counts at once).
const adminIds = new Set(config.adminUserIds)
if (adminIds.size > 0) console.log(`admins from admin.userIds: ${adminIds.size}`)

// The web UI: our build (npm run web:build), or a redirect to open.sonolus.com.
const { share } = config
const built = share.mode === 'redirect' || existsSync(join(share.publicPath, 'index.html'))
if (share.mode === 'redirect') console.log(`web UI: redirects to open.sonolus.com/${share.root}`)
else console.log(built ? `web UI: ${share.publicPath} at /` : `no web UI (${share.publicPath} has no index.html; npm run web:build)`)

// With a database every player can sign in and submit results; without one, only admins sign in (in memory).
const sessions = db ? new DbSessions(db) : undefined
// The server's status and health; the catalog's counts come from the app, made below.
let counts = () => ({ songs: 0, levels: 0, unbuildable: 0, hidden: 0 })
const status = createStatus({
    ...(db ? { db } : {}),
    ...(bucket ? { bucket: { publicUrl: bucket.publicUrl, store: bucket.store } } : {}),
    catalog: () => counts(),
    disks: [
        ...(config.storage.kind === 'disk' ? [{ label: 'store', path: config.storage.dir }] : []),
        { label: 'catalog', path: dirname(config.catalogPath) },
    ],
    limits: config.limits,
    maintenance,
    ffmpeg: () => hasFfmpeg(config.ffmpeg),
    ...(config.driveRoot ? { drive: async () => (await createDrive(config).listFolder(config.driveRoot!), true) } : {}),
    activity,
    ...(version ? { version } : {}),
})
const {
    app,
    reload,
    catalog: served,
    counts: servedCounts,
} = createApp({
    config,
    catalog,
    store,
    resources,
    publisher,
    builders: createBuilders(sources, simaiConverter, { audio, thumbnail: toThumbnail, background: toBackground }),
    uploadTools: { audio, thumbnail: toThumbnail, background: toBackground },
    onBuildError: (error) => (counters.buildFailed(), console.error('file build failed:', error instanceof Error ? error.message : error)),
    // Each line starts with the status.
    onErrorResponse: (line) => (counters.response(Number.parseInt(line, 10)), console.error(new Date().toISOString(), line)),
    sessions,
    admin:
        db || adminIds.size > 0
            ? {
                  sessions: sessions ?? new MemorySessions(),
                  adminIds,
                  maintenance,
                  jobs,
                  ...(cleanup ? { cleanup } : {}),
                  reloadCatalog,
                  log: (line) => console.log(`admin: ${line}`),
                  catalog: {
                      staged: () => readStaged(catalogs),
                      applied: () => listApplied(catalogs),
                      discard: () => discardStaged(catalogs),
                  },
              }
            : undefined,
    hiddenSongs: db ? await hiddenSongs(db) : undefined,
    posts: db ? await loadPosts(db) : undefined,
    songOverrides: db ? await loadOverrides(db) : undefined,
    levelOverrides: db
        ? await loadLevelOverrides(
              db,
              async (key) => {
                  const stored = await store.get(objectName('level_data', key))
                  return stored ? readAll(stored.stream) : undefined
              },
              (line) => console.error(`level data override skipped, ${line}`),
          )
        : undefined,
    results: db && { db, mode: config.resultValidation, retention: RETENTION },
    share: built ? share : undefined,
    activity,
    status,
    ...(commit ? { commit } : {}),
    adminRoutes: createAdminRouter(config.adminToken, {
        maintenance,
        jobs,
        ...(cleanup ? { cleanup } : {}),
        reloadCatalog,
        status,
        ...(commit ? { commit } : {}),
    }),
})
counts = servedCounts

if (maintenanceSchedule) {
    startSchedule(maintenanceSchedule, () => maintenance.start('schedule'), { onNext: (at) => maintenance.setNextRun(at) })
    // A run the schedule missed while the server was down, checked once 10 minutes after start.
    if (db)
        setTimeout(
            () =>
                void catchUp(db, maintenanceSchedule, maintenance).then(
                    (started) => started && console.log('maintenance: the last scheduled run was missed, running it now'),
                    dbError('checking for a missed maintenance'),
                ),
            10 * 60_000,
        ).unref()
}

// The cleanup: replays past the cap or the age, expired sessions, stale pending uploads, unused files. A minute after
// each start, and by admin.cleanupSchedule.
if (cleanup) {
    setTimeout(() => cleanup.start('start'), 60_000).unref()
    if (cleanupSchedule) startSchedule(cleanupSchedule, () => cleanup.start('schedule'), { onNext: (at) => cleanup.setNextRun(at) })
}
// Daily, at midnight UTC: the day's report in the activity log.
if (db) scheduleDailyReport({ db, activity, counters, onError: (error) => console.error('daily report failed:', error) })

const listening = () => {
    console.log(`${catalog.songs.length} songs, listening on ${config.host ?? ''}:${config.port} as ${config.address}`)
    void activity.write({
        actor: 'server',
        kind: 'server.start',
        title: `Server started${version ? ` (${version})` : ''}`,
        detail: { songs: catalog.songs.length, ...(version ? { version } : {}) },
    })
}
const server = config.host ? app.listen(config.port, config.host, listening) : app.listen(config.port, listening)

// A restart or deploy (systemd's SIGTERM, or Ctrl-C): requests in flight finish, up to 20 s, then the process ends.
let stopping = false
const stop = (signal: string) => {
    if (stopping) return
    stopping = true
    console.log(`${signal}: stopping, letting requests in flight finish`)
    void stopGracefully(server).then(() => {
        console.log('stopped')
        process.exit(0)
    })
}
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))
