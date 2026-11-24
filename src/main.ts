import './env.js'

import { loadCatalog } from './catalog/load.js'
import { createDrive, createStore, loadConfig } from './config.js'
import { simaiConverter } from './converter/index.js'
import { openConfiguredDatabase } from './db/index.js'
import { recordLevels } from './db/levels.js'
import { loadResources, saveResource } from './db/resources.js'
import { DbSessions } from './db/sessions.js'
import { createBuilders } from './files/builders.js'
import { toBackground } from './files/background.js'
import { toThumbnail } from './files/thumbnail.js'
import { createFfmpeg, hasFfmpeg } from './files/ffmpeg.js'
import { ResourceIndex } from './files/route.js'
import { SourceCache } from './files/sources.js'
import { RETENTION } from './db/retention.js'
import { scheduleCleanup } from './results/retention.js'
import { createApp } from './sonolus/server.js'

const config = loadConfig()
const store = await createStore(config)
const sources = new SourceCache(store, createDrive(config))
const catalog = await loadCatalog(config.catalogPath)
if (!(await hasFfmpeg(config.ffmpeg))) console.warn(`ffmpeg not found (${config.ffmpeg}): set FFMPEG, or ogg tracks and previews fail to build`)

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
        ? `database: ${config.databaseUrl!.split(':')[0]}; results submitted, validation ${config.resultValidation === 'enforce' ? 'enforced' : 'logged only (RESULT_VALIDATION=log)'}`
        : 'no database (DATABASE_URL): no sign-in or result submits',
)

// With a database every player can sign in and submit results.
const { app } = createApp({
    config,
    catalog,
    store,
    resources,
    builders: createBuilders(sources, simaiConverter, { audio: createFfmpeg(config.ffmpeg), thumbnail: toThumbnail, background: toBackground }),
    onBuildError: (error) => console.error('file build failed:', error instanceof Error ? error.message : error),
    onErrorResponse: (line) => console.error(new Date().toISOString(), line),
    sessions: db ? new DbSessions(db) : undefined,
    results: db && { db, mode: config.resultValidation, retention: RETENTION },
})

// Nightly: replays past the cap or the age, expired sessions, stale pending uploads, unreferenced files.
if (db) scheduleCleanup({ db, store, retention: RETENTION, log: (line) => console.log(line) })

const listening = () => console.log(`${catalog.songs.length} songs, listening on ${config.host ?? ''}:${config.port} as ${config.address}`)
if (config.host) app.listen(config.port, config.host, listening)
else app.listen(config.port, listening)
