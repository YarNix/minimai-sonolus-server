import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'

import { countNotes } from 'sonolus-minimai-engine'

import { simaiConverter } from '../src/converter/index.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, listenDuringSuite } from './support.js'

// What each difficulty of fixtures/drive/f-plain plays, read off its maidata by hand. Every difficulty differs in its
// note counts, so a level served with another difficulty's chart shows here by name.
const PLAIN_SONG = {
    Easy: { tap: 2, hold: 0, slide: 0, touch: 0, break: 0 },
    Basic: { tap: 4, hold: 0, slide: 0, touch: 0, break: 0 },
    Advanced: { tap: 5, hold: 0, slide: 0, touch: 0, break: 1 },
    Expert: { tap: 3, hold: 1, slide: 1, touch: 0, break: 0 },
    Master: { tap: 1, hold: 1, slide: 0, touch: 2, break: 0 },
}

type Level = { name: string; tags: { title: unknown }[]; data: { url: string } }

describe('each level serves its own difficulty’s chart', async () => {
    const { catalog, store, sources } = await ingestSample()
    const { app } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders: createBuilders(sources, simaiConverter),
    })
    const base = listenDuringSuite(app)
    const json = async <T>(path: string) => {
        const response = await fetch(new URL(path, base()))
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    /** The note counts of a level's data as served: the file the app downloads. */
    const servedNotes = async (level: Level) => {
        const response = await fetch(new URL(level.data.url, base()))
        assert.equal(response.status, 200, level.data.url)
        const data = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString('utf8')) as { entities: never[] }
        return countNotes(data.entities)
    }

    it('serves each Plain Song difficulty with that difficulty’s notes', async () => {
        const song = catalog.songs.find((s) => s.title === 'Plain Song')!
        const { item } = await json<{ item: { levels: Level[] } }>(`/sonolus/playlists/${song.songKey}`)
        const served = Object.fromEntries(
            await Promise.all(item.levels.map(async (level) => [String(level.tags[0]?.title), await servedNotes(level)] as const)),
        )
        assert.deepEqual(served, PLAIN_SONG)
    })
    it('serves the same notes from a level’s own page as from its playlist', async () => {
        const song = catalog.songs.find((s) => s.title === 'Plain Song')!
        for (const chart of song.charts) {
            const { item } = await json<{ item: Level }>(`/sonolus/levels/${chart.name}`)
            const difficulty = String(item.tags[0]?.title) as keyof typeof PLAIN_SONG
            assert.deepEqual(await servedNotes(item), PLAIN_SONG[difficulty], chart.name)
        }
    })
})
