import { cp, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { Catalog } from '../src/catalog/schema.js'
import { indexZetaraku, type ZetarakuData } from '../src/catalog/zetaraku.js'
import { FixtureDriveSource } from '../src/drive/source.js'
import { SourceCache } from '../src/files/sources.js'
import { ingestSongs } from '../src/ingest/ingest.js'
import type { SongRow } from '../src/ingest/rows.js'
import { MemoryStore } from '../src/storage/memoryStore.js'

export const FIXTURES = resolve(import.meta.dirname, '../fixtures')

export const readJson = async <T>(name: string): Promise<T> =>
    JSON.parse(await (await import('node:fs/promises')).readFile(join(FIXTURES, name), 'utf8')) as T

export const sampleRows = () => readJson<SongRow[]>('songs.sample.json')

export const sampleZetaraku = async () => indexZetaraku(await readJson<ZetarakuData>('zetaraku.sample.json'))


export const fixtureDrive = () => new FixtureDriveSource(join(FIXTURES, 'drive'))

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
