import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { loadConfig } from '../src/config.js'
import { ApiDriveSource, LIST_BATCH } from '../src/drive/api.js'
import { ListedDrive, listAll } from '../src/drive/prefetch.js'
import { ResilientDriveSource } from '../src/drive/resilient.js'
import { type DriveBatch, DriveError, type DriveSource, type Fetch, hasBatch } from '../src/drive/source.js'
import { runIngest } from '../src/ingest/run.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { FIXTURES, fixtureDrive } from './support.js'

const NOW = new Date('2026-11-19T20:00:00Z')
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

/** The fixture Drive, also answering batched listings (counted), as the Drive API does. */
const batchedFixture = () => {
    const inner = fixtureDrive()
    const counts = { listFolder: 0, listFolders: 0 }
    const drive: DriveSource & DriveBatch = {
        listFolder: (id) => (counts.listFolder++, inner.listFolder(id)),
        download: (id) => inner.download(id),
        listFolders: async (ids) => (
            counts.listFolders++,
            new Map(await Promise.all(ids.map(async (id) => [id, await inner.listFolder(id)] as const)))
        ),
    }
    return { drive, counts }
}

describe('batched listing through the Drive API', () => {
    it('lists many folders in one batch request, with checksums, leaving out the folders it could not finish', async () => {
        const calls: { url: string; init?: RequestInit }[] = []
        const part = (i: number, status: string, body: unknown) =>
            `--batch_r\r\nContent-Type: application/http\r\nContent-ID: <response-item${i}>\r\n\r\nHTTP/1.1 ${status}\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`
        const fetch: Fetch = async (url, init) => {
            calls.push({ url, init })
            const reply =
                [
                    part(0, '200 OK', {
                        files: [
                            { id: 'm1', name: 'maidata.txt', mimeType: 'text/plain', modifiedTime: '2024-05-29T10:00:00Z' },
                            {
                                id: 'sub',
                                name: 'old',
                                mimeType: 'application/vnd.google-apps.folder',
                                modifiedTime: '2024-05-29T10:00:00Z',
                            },
                        ],
                    }),
                    part(1, '200 OK', { files: [], nextPageToken: 'more' }),
                    part(2, '403 Forbidden', { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }),
                    part(3, '200 OK', {}),
                ].join('') + '--batch_r--\r\n'
            return new Response(reply, { headers: { 'content-type': 'multipart/mixed; boundary=batch_r' } })
        }
        const listed = await new ApiDriveSource('k', fetch, () => NOW).listFolders(['a', 'b', 'c', "it's"])
        assert.deepEqual(listed.get('a'), [{ id: 'm1', name: 'maidata.txt', modified: '2024-05-29' }])
        assert.equal(listed.has('b'), false, 'needs a second page')
        assert.equal(listed.has('c'), false, 'failed in the batch')
        assert.deepEqual(listed.get("it's"), [])
        assert.equal(calls.length, 1)
        assert.equal(calls[0]!.url, 'https://www.googleapis.com/batch/drive/v3')
        assert.equal(calls[0]!.init?.method, 'POST')
        assert.equal(new Headers(calls[0]!.init?.headers).get('x-goog-api-key'), 'k')
        const gets = ((calls[0]!.init?.body ?? '') as string).match(/^GET .+$/gm)!
        assert.equal(gets.length, 4)
        assert.equal(new URL(gets[3]!.slice(4), 'https://x').searchParams.get('q'), "'it\\'s' in parents and trashed = false")
    })
    it('treats a reply that is not multipart as a retryable failure', async () => {
        await assert.rejects(
            new ApiDriveSource('k', async () => json({})).listFolders(['a']),
            (error: unknown) => error instanceof DriveError && error.retryable,
        )
    })
    it('refuses more folders than fit in one query', async () => {
        const ids = Array.from({ length: LIST_BATCH + 1 }, (_, i) => `f${i}`)
        await assert.rejects(new ApiDriveSource('k', async () => json({})).listFolders(ids), /at most/)
    })
    it('splits a long list into batches and drops repeats', async () => {
        const seen: number[] = []
        const drive: DriveBatch = { listFolders: async (ids) => (seen.push(ids.length), new Map(ids.map((id) => [id, []]))) }
        const ids = Array.from({ length: LIST_BATCH * 2 + 5 }, (_, i) => `f${i}`)
        const { listings, requests } = await listAll(drive, [...ids, 'f0', 'f1'])
        assert.equal(requests, 3)
        assert.deepEqual(
            seen.toSorted((a, b) => a - b),
            [5, LIST_BATCH, LIST_BATCH],
        )
        assert.equal(listings.size, ids.length)
    })
    it('is offered by the retry wrapper only when the inner source has it, and retried there', async () => {
        assert.equal(hasBatch(new ResilientDriveSource(fixtureDrive())), false)
        let calls = 0
        const flaky: DriveSource & DriveBatch = {
            listFolder: async () => [],
            download: async () => Buffer.alloc(0),
            listFolders: async (ids) => {
                if (++calls === 1) throw new DriveError('rate limited', true)
                return new Map(ids.map((id) => [id, []]))
            },
        }
        const resilient = new ResilientDriveSource(flaky, { waits: [0], sleep: async () => undefined })
        assert.ok(hasBatch(resilient))
        assert.equal((await resilient.listFolders(['x'])).size, 1)
        assert.equal(calls, 2)
    })
    it('answers listFolder from the listings and asks the inner source for anything else', async () => {
        const inner: DriveSource = {
            listFolder: async () => [{ id: 'live', name: 'maidata.txt', modified: 'x' }],
            download: async (id) => Buffer.from(id),
        }
        const drive = new ListedDrive(inner, new Map([['known', []]]))
        assert.deepEqual(await drive.listFolder('known'), [])
        assert.equal((await drive.listFolder('other'))[0]!.id, 'live')
        assert.equal((await drive.download('f')).toString(), 'f')
    })
    it('lets ingest list every song folder in batches instead of one by one', async () => {
        const dir = await mkdtemp(join(tmpdir(), 'ingest-'))
        const config = loadConfig({
            data: {
                songs: join(FIXTURES, 'songs.sample.json'),
                zetaraku: join(FIXTURES, 'zetaraku.sample.json'),
                catalog: join(dir, 'catalog.json'),
            },
        })
        const { drive, counts } = batchedFixture()
        const lines: string[] = []
        const batched = await runIngest(config, { drive, store: new MemoryStore() }, { all: true, log: (l) => lines.push(l) })
        assert.equal(counts.listFolder, 0)
        assert.equal(counts.listFolders, 1)
        assert.ok(lines.some((l) => /listed \d+ song folders in 1 Drive API requests/.test(l)))
        const plain = await runIngest(config, { drive: fixtureDrive(), store: new MemoryStore() }, { all: true, log: () => undefined })
        assert.deepEqual(
            batched.catalog.songs.map((s) => s.songKey),
            plain.catalog.songs.map((s) => s.songKey),
        )
    })
})
