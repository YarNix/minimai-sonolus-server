import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { DriveSource } from '../src/drive/source.js'
import { SourceCache } from '../src/files/sources.js'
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
