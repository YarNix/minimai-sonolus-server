import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createActivity } from './admin/activity.js'
import { createCounters, scheduleDailyReport } from './admin/report.js'
import { createStatus } from './admin/status.js'

import { loadCatalog } from './catalog/load.js'
import { createPublicBucket, createDrive, createStore, loadConfig } from './config.js'
import { simaiConverter } from './converter/index.js'
import { openConfiguredDatabase } from './db/index.js'
import { recordLevels } from './db/levels.js'
import { loadPosts } from './db/posts.js'
import { loadResources, saveResource, setRescObject } from './db/resources.js'
import { DbSessions } from './db/sessions.js'
import { createBuilders } from './files/builders.js'
import { toBackground } from './files/background.js'
import { toThumbnail } from './files/thumbnail.js'
import { createFfmpeg, hasFfmpeg } from './files/ffmpeg.js'
import { createPublisher } from './files/publish.js'
import { ResourceIndex } from './files/route.js'
import { SourceCache } from './files/sources.js'
import { RETENTION } from './db/retention.js'
import { scheduleCleanup } from './results/retention.js'
import { createApp } from './sonolus/server.js'

const config = loadConfig()
const store = await createStore(config)
const sources = new SourceCache(store, createDrive(config))
const catalog = await loadCatalog(config.catalogPath)
if (!(await hasFfmpeg(config.ffmpeg))) console.warn(`ffmpeg not found (${config.ffmpeg}): set ffmpeg in config.json, or ogg tracks and previews fail to build`)

const db = await openConfiguredDatabase(config)
const dbError = (what: string) => (error: unknown) => console.error(`database: ${what} failed:`, error instanceof Error ? error.message : error)
const resources = new ResourceIndex(db && ((entry) => void saveResource(db, entry).catch(dbError('saving a resource'))))
if (db) {
    resources.load(await loadResources(db))
    // The songs and levels of a catalog ingested before the database (or before this schema), recorded in the background.
    void recordLevels(db, catalog).catch(dbError('recording songs and levels'))
}
console.log(
    db
        ? `database: ${config.databaseUrl!.split(':')[0]}; results submitted, validation ${config.resultValidation === 'enforce' ? 'enforced' : 'logged only (resultValidation: log)'}`
        : 'no database (database.url): no sign-in or result submits',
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
            if (!(await setRescObject(db, key, object))) return false
            resources.setRescObject(kind, key, object)
            return true
        },
        onError: (error, object) => console.error(`copying ${object} to the bucket failed:`, error instanceof Error ? error.message : error),
    })
if (bucket) console.log(publisher ? `bucket: files copied to ${bucket.publicUrl} when first served, and served from there` : 'bucket: not used without a database')

// The activity log (nothing without a database), and the day's counts for its daily report.
const activity = createActivity(db)
const counters = createCounters()
/** The git commit the server runs, for the status post. */
const version = (() => {
    try {
        return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    } catch {
        return undefined
    }
})()

// The server's status and health; the catalog's counts come from the app, made below.
let counts = () => ({ songs: 0, levels: 0, unbuildable: 0, hidden: 0 })
const status = createStatus({
    ...(db ? { db } : {}),
    ...(bucket ? { bucket: { publicUrl: bucket.publicUrl, store: bucket.store } } : {}),
    catalog: () => counts(),
    disks: [...(config.storage.kind === 'disk' ? [{ label: 'store', path: config.storage.dir }] : []), { label: 'catalog', path: dirname(config.catalogPath) }],
    limits: config.limits,
    ffmpeg: () => hasFfmpeg(config.ffmpeg),
    ...(config.driveRoot ? { drive: async () => (await createDrive(config).listFolder(config.driveRoot!), true) } : {}),
    activity,
    ...(version ? { version } : {}),
})

// The web UI: our build (npm run web:build), or a redirect to open.sonolus.com.
const { share } = config
const built = share.mode === 'redirect' || existsSync(join(share.publicPath, 'index.html'))
if (share.mode === 'redirect') console.log(`web UI: redirects to open.sonolus.com/${share.root}`)
else console.log(built ? `web UI: ${share.publicPath} at /` : `no web UI (${share.publicPath} has no index.html; npm run web:build)`)

// With a database every player can sign in and submit results.
const { app, catalog: served, counts: servedCounts } = createApp({
    config,
    catalog,
    store,
    resources,
    publisher,
    builders: createBuilders(sources, simaiConverter, { audio: createFfmpeg(config.ffmpeg), thumbnail: toThumbnail, background: toBackground }),
    onBuildError: (error) => (counters.buildFailed(), console.error('file build failed:', error instanceof Error ? error.message : error)),
    // Each line starts with the status.
    onErrorResponse: (line) => (counters.response(Number.parseInt(line, 10)), console.error(new Date().toISOString(), line)),
    sessions: db ? new DbSessions(db) : undefined,
    results: db && { db, mode: config.resultValidation, retention: RETENTION },
    posts: db ? await loadPosts(db) : undefined,
    share: built ? share : undefined,
    activity,
    status,
})
counts = servedCounts

// Nightly: replays past the cap or the age, expired sessions, stale pending uploads, unreferenced files.
if (db) scheduleCleanup({ db, store, bucket: bucket?.store, catalog: served, retention: RETENTION, log: (line) => console.log(line), activity })
// Daily, at midnight UTC: the day's report in the activity log.
if (db) scheduleDailyReport({ db, activity, counters, onError: (error) => console.error('daily report failed:', error) })

const listening = () => {
    console.log(`${catalog.songs.length} songs, listening on ${config.host ?? ''}:${config.port} as ${config.address}`)
    void activity.write({ actor: 'server', kind: 'server.start', title: `Server started${version ? ` (${version})` : ''}`, detail: { songs: catalog.songs.length } })
}
if (config.host) app.listen(config.port, config.host, listening)
else app.listen(config.port, listening)
