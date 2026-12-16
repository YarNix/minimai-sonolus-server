import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ApiDriveSource } from '../src/drive/api.js'
import { DriveError, type DriveSource, type Fetch } from '../src/drive/source.js'
import { SourceCache } from '../src/files/sources.js'
import { MAX_FAILED_DOWNLOADS, ingestSongs } from '../src/ingest/ingest.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { fixtureDrive, ingestSample, sampleRows } from './support.js'

const sorry = () =>
    new Response('<html><head><title>Sorry...</title></head></html>', {
        status: 403,
        headers: { 'content-type': 'text/html; charset=UTF-8' },
    })

describe("Google's automated-traffic block on API downloads", () => {
    it('switches to the public download link and stays there', async () => {
        let apiCalls = 0
        const fetch: Fetch = async () => (apiCalls++, sorry())
        const fallback: DriveSource = { listFolder: async () => [], download: async (id) => Buffer.from(`public ${id}`) }
        const api = new ApiDriveSource('k', fetch, undefined, fallback)
        assert.equal((await api.download('a')).toString(), 'public a')
        assert.equal((await api.download('b')).toString(), 'public b')
        assert.equal(apiCalls, 1)
        assert.equal(api.downloadsBlocked, true)
    })
    it('without a fallback, reports the block as not worth retrying in seconds', async () => {
        await assert.rejects(new ApiDriveSource('k', async () => sorry()).download('a'), (error: unknown) => {
            assert.ok(error instanceof DriveError)
            assert.equal(error.blocked, true)
            assert.equal(error.retryable, false)
            assert.match(error.message, /automated-traffic block/)
            return true
        })
    })
})

describe('ingest when downloads fail', () => {
    it('skips the song, keeps its previous entry, stops downloading after a run of failures, and uses the cache', async () => {
        const { catalog: previous } = await ingestSample()
        const rows = await sampleRows()
        const inner = fixtureDrive()
        let attempts = 0
        const refusing: DriveSource = {
            listFolder: (id) => inner.listFolder(id),
            download: async () => {
                attempts++
                throw new DriveError('HTTP 403 (blocked)', false, true)
            },
        }
        const store = new MemoryStore()
        // The last row's maidata is already cached, so it is ingested even after downloading stops.
        const last = rows.at(-1)!
        const lastMaidata = (await inner.listFolder(last.id)).find((f) => f.name === 'maidata.txt')!
        await new SourceCache(store, inner).get({ id: lastMaidata.id, modified: lastMaidata.modified, ext: 'txt' })

        // The other rows twice, so the failures run past the limit before the last row.
        const others = rows.slice(0, -1)
        const { catalog, report } = await ingestSongs([...others, ...others, last], previous, {
            drive: refusing,
            sources: new SourceCache(store, refusing),
        })

        assert.equal(attempts, MAX_FAILED_DOWNLOADS)
        const lastRow = report.find((r) => r.title === last.title)!
        assert.deepEqual(
            lastRow.warnings.filter((w) => /download|refusing/.test(w)),
            [],
        )
        assert.ok(
            report.some((r) =>
                r.warnings.some((w) => /maidata.txt download failed: HTTP 403 \(blocked\); kept the previous entry/.test(w)),
            ),
        )
        assert.ok(report.some((r) => r.warnings.some((w) => /Drive kept refusing downloads, so ingest stopped downloading/.test(w))))
        assert.deepEqual(
            [...new Set(catalog.songs.map((s) => s.songKey))].toSorted(),
            previous.songs.map((s) => s.songKey).toSorted(),
            'every song is still there: from the cache or from the previous catalog',
        )
    })
})
