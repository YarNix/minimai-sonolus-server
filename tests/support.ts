import { createHash } from 'node:crypto'
import { cp, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { join, resolve } from 'node:path'
import { after, before } from 'node:test'

import { PGlite } from '@electric-sql/pglite'

import type { Catalog } from '../src/catalog/schema.js'
import { type Database, pgliteDatabase } from '../src/db/database.js'
import { loadMigrations, migrate } from '../src/db/migrations.js'
import { indexZetaraku, type ZetarakuData } from '../src/catalog/zetaraku.js'
import { FolderDriveSource } from '../src/drive/source.js'
import { SourceCache } from '../src/files/sources.js'
import { ingestSongs } from '../src/ingest/ingest.js'
import type { SongRow } from '../src/ingest/rows.js'
import { MemoryStore } from '../src/storage/memoryStore.js'

export const FIXTURES = resolve(import.meta.dirname, '../fixtures')

export const readJson = async <T>(name: string): Promise<T> =>
    JSON.parse(await (await import('node:fs/promises')).readFile(join(FIXTURES, name), 'utf8')) as T

export const sampleRows = () => readJson<SongRow[]>('songs.sample.json')

export const sampleZetaraku = async () => indexZetaraku(await readJson<ZetarakuData>('zetaraku.sample.json'))

export const fixtureDrive = () => new FolderDriveSource(join(FIXTURES, 'drive'))

export const ingestSample = async (when = new Date('2026-11-18T00:00:00Z')) => {
    const store = new MemoryStore()
    const drive = fixtureDrive()
    const sources = new SourceCache(store, drive)
    const result = await ingestSongs(await sampleRows(), undefined, { drive, sources, zetaraku: await sampleZetaraku(), now: () => when })
    return { ...result, store, sources, drive }
}

export const copyPack = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pack-'))
    await cp(join(FIXTURES, 'pack'), dir, { recursive: true })
    return dir
}

export type { Catalog }

/** The snapshot's name part: it changes with the migrations, the runner that applies them, or PGlite. */
export const snapshotKey = (parts: { migrations: { version: string; sql: string }[]; runner: string; pglite: string }) =>
    createHash('sha1')
        .update(parts.pglite)
        .update('\n')
        .update(parts.runner)
        .update('\n')
        .update(parts.migrations.map((m) => `${m.version}\n${m.sql}`).join('\n'))
        .digest('hex')
        .slice(0, 12)

/**
 * The migrated database's files, built once and kept in the temp folder for every test process: its name holds a hash
 * of the migrations, their runner and the PGlite version (`snapshotKey`), so changing any builds a new one. Written
 * whole, then renamed in, so a process never reads one half written.
 */
const PGLITE_PACKAGE = resolve(import.meta.dirname, '../node_modules/@electric-sql/pglite/package.json')
const MIGRATION_RUNNER = resolve(import.meta.dirname, '../src/db/migrations.ts')

const migratedSnapshot = async (): Promise<Blob> => {
    const pglite = JSON.parse(await readFile(PGLITE_PACKAGE, 'utf8')) as { version: string }
    const hash = snapshotKey({
        migrations: await loadMigrations(),
        runner: await readFile(MIGRATION_RUNNER, 'utf8'),
        pglite: pglite.version,
    })
    const path = join(tmpdir(), `minimai-test-db-${hash}.tar`)
    const cached = await readFile(path).catch(() => undefined)
    if (cached) return new Blob([new Uint8Array(cached)])
    const pg = new PGlite()
    await migrate(pgliteDatabase(pg))
    const snapshot = await pg.dumpDataDir('none')
    await pg.close()
    const partial = `${path}.${process.pid}`
    await writeFile(partial, new Uint8Array(await snapshot.arrayBuffer()))
    await rename(partial, path).catch(() => undefined)
    return snapshot
}
let snapshot: Promise<Blob> | undefined
/** The databases handed out; a PGlite loaded from a snapshot keeps the process alive until it is closed. */
const handedOut: Database[] = []
// Closed when the test file ends, for the tests that never close theirs.
after(async () => {
    for (const db of handedOut) await db.close().catch(() => undefined)
})

/** A fresh in-memory database with every migration applied, loaded from the snapshot instead of migrating again. */
export const migratedDatabase = async (): Promise<Database> => {
    snapshot ??= migratedSnapshot()
    const db = pgliteDatabase(new PGlite({ loadDataDir: await snapshot }))
    handedOut.push(db)
    return db
}

/**
 * An HTTP app listening while a suite's tests run, and its base URL. Started in `before`, so a suite whose tests are
 * all filtered out (`--test-name-pattern`) opens nothing: its `after` is skipped too, and a server opened in the suite's
 * body would keep the process from exiting.
 */
export const listenDuringSuite = (app: { listen: (port: number) => import('node:http').Server }) => {
    let server: import('node:http').Server | undefined
    before(() => {
        server = app.listen(0)
    })
    after(() => server?.close())
    return () => `http://127.0.0.1:${(server!.address() as AddressInfo).port}`
}

/** The database, writing down each query it runs (the transaction's too), to check which ones run. */
export const recording = (db: Database, texts: string[]): Database => ({
    ...db,
    query: (text, params) => (texts.push(text), db.query(text, params)),
    transaction: (fn) =>
        db.transaction((tx) =>
            fn({ query: (text, params) => (texts.push(text), tx.query(text, params)), exec: (sql) => (texts.push(sql), tx.exec(sql)) }),
        ),
})
