import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'

import type { DriveSource } from '../src/drive/source.js'
import { SourceCache, sourceObject } from '../src/files/sources.js'
import { MemoryStore } from '../src/storage/memoryStore.js'

describe('source cache', () => {
    it('shares one download among requests for one file at once, then serves it from storage', async () => {
        let downloads = 0
        const drive = {
            download: async () => {
                downloads++
                await new Promise((r) => setTimeout(r, 20))
                return Buffer.from('cover')
            },
        } as unknown as DriveSource
        const sources = new SourceCache(new MemoryStore(), drive)
        const ref = { id: 'cover-id', modified: '2026-11-24', ext: 'png' }
        const both = await Promise.all([sources.get(ref), sources.get(ref)])
        assert.deepEqual(both.map(String), ['cover', 'cover'])
        assert.equal(downloads, 1)
        assert.equal(String(await sources.get(ref)), 'cover')
        assert.equal(downloads, 1, 'cached')
    })
})

describe('source object names', () => {
    const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')
    it("keep a Drive file's name as it always was", () => {
        assert.equal(sourceObject({ id: '1AbC_d-9xYz', modified: '2024-01-02' }), `source/1AbC_d-9xYz-${sha1('2024-01-02').slice(0, 10)}`)
    })
    it('tell local files apart whose paths differ only in characters a name cannot hold', () => {
        const modified = '2024-01-02T03:04:05.000Z'
        const a = sourceObject({ id: '22 BUDDiES/ドラゴン/track.mp3', modified })
        const b = sourceObject({ id: '22 BUDDiES/ハッピー/track.mp3', modified })
        assert.notEqual(a, b)
        assert.match(a, /^source\/[A-Za-z0-9_-]+$/)
        assert.notEqual(sourceObject({ id: 'a b/x', modified }), sourceObject({ id: 'a_b/x', modified }))
    })
})
