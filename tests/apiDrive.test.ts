import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ApiDriveSource, listingModified } from '../src/drive/api.js'
import { DriveError, type Fetch, normalizeModified } from '../src/drive/source.js'

const NOW = new Date('2026-11-18T20:00:00Z')
const KEY = 'test-key'

type Call = { url: URL; headers: Headers }
const recording = (replies: Response[]) => {
    const calls: Call[] = []
    const fetch: Fetch = async (url, init) => {
        calls.push({ url: new URL(url), headers: new Headers(init?.headers) })
        return replies.shift() ?? new Response('', { status: 500 })
    }
    return { calls, fetch }
}
const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const apiError = (status: number, reason: string) => json({ error: { code: status, message: reason, errors: [{ reason }] } }, status)
const rejects = (promise: Promise<unknown>, retryable: boolean) =>
    assert.rejects(promise, (error: unknown) => error instanceof DriveError && error.retryable === retryable)

describe('listingModified', () => {
    it('matches what HttpDriveSource reads off the folder view', () => {
        assert.equal(listingModified('2023-08-08T17:00:00.000Z', NOW), normalizeModified('8/8/23', NOW))
        assert.equal(listingModified('2026-11-03T12:00:00.000Z', NOW), normalizeModified('Nov 3', NOW))
        assert.equal(listingModified('2026-11-18T17:05:00.000Z', NOW), normalizeModified('9:05 AM', NOW))
    })
    it('uses the Pacific date, not UTC', () => assert.equal(listingModified('2026-03-02T03:00:00.000Z', NOW), '2026-03-01'))
})

describe('ApiDriveSource', () => {
    it('lists the files of a folder across pages, skipping subfolders', async () => {
        const { calls, fetch } = recording([
            json({
                files: [
                    { id: 'm', name: 'maidata.txt', mimeType: 'text/plain', modifiedTime: '2024-05-29T10:00:00.000Z' },
                    { id: 'sub', name: 'old', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2024-05-29T10:00:00.000Z' },
                ],
                nextPageToken: 'p2',
            }),
            json({ files: [{ id: 't', name: 'track.mp3', mimeType: 'audio/mpeg', modifiedTime: '2023-08-08T17:00:00.000Z' }] }),
        ])
        const files = await new ApiDriveSource(KEY, fetch, () => NOW).listFolder("it's")
        assert.deepEqual(files, [
            { id: 'm', name: 'maidata.txt', modified: '2024-05-29' },
            { id: 't', name: 'track.mp3', modified: '2023-08-08' },
        ])
        assert.equal(calls[0]!.url.searchParams.get('q'), "'it\\'s' in parents and trashed = false")
        assert.equal(calls[1]!.url.searchParams.get('pageToken'), 'p2')
    })

    it('lists only the subfolders when asked for them', async () => {
        const { fetch } = recording([
            json({
                files: [
                    { id: 'm', name: 'maidata.txt', mimeType: 'text/plain', modifiedTime: '2024-05-29T10:00:00.000Z' },
                    { id: 'sub', name: 'Song', mimeType: 'application/vnd.google-apps.folder', modifiedTime: '2024-05-29T10:00:00.000Z' },
                ],
            }),
        ])
        assert.deepEqual(await new ApiDriveSource(KEY, fetch, () => NOW).listSubfolders('root'), [
            { id: 'sub', name: 'Song', modified: '2024-05-29' },
        ])
    })

    it('downloads with alt=media and keeps the key out of the URL', async () => {
        const { calls, fetch } = recording([new Response(Buffer.from('bytes'))])
        assert.equal((await new ApiDriveSource(KEY, fetch).download('abc')).toString(), 'bytes')
        assert.equal(calls[0]!.url.pathname, '/drive/v3/files/abc')
        assert.equal(calls[0]!.url.searchParams.get('alt'), 'media')
        assert.equal(calls[0]!.url.searchParams.has('key'), false)
        assert.equal(calls[0]!.headers.get('x-goog-api-key'), KEY)
    })

    it('retries rate limits and server errors, not a missing file, a bad key or the daily quota', async () => {
        const source = (reply: Response) => new ApiDriveSource(KEY, recording([reply]).fetch)
        await rejects(source(apiError(403, 'userRateLimitExceeded')).download('a'), true)
        await rejects(source(apiError(429, 'rateLimitExceeded')).download('a'), true)
        await rejects(source(new Response('', { status: 503 })).download('a'), true)
        await rejects(source(apiError(404, 'notFound')).download('a'), false)
        await rejects(source(apiError(400, 'badRequest')).download('a'), false)
        await rejects(source(apiError(403, 'dailyLimitExceeded')).download('a'), false)
    })

    it('names the reason without the key', async () => {
        const fetch = recording([apiError(403, 'forbidden')]).fetch
        await assert.rejects(new ApiDriveSource(KEY, fetch).download('a'), (error: Error) => {
            assert.equal(error.message, 'file a: HTTP 403 (forbidden)')
            return true
        })
    })

    it('treats a network failure as retryable', async () => {
        const fetch: Fetch = async () => {
            throw new TypeError('fetch failed')
        }
        await rejects(new ApiDriveSource(KEY, fetch).listFolder('f'), true)
    })
})

describe(
    'ApiDriveSource against real Drive',
    { skip: !process.env.GOOGLE_API_KEY && 'set GOOGLE_API_KEY (and DRIVE_LIVE=1) to run' },
    () => {
        it('lists a public folder the same way the folder view does', { skip: process.env.DRIVE_LIVE !== '1' }, async () => {
            const { HttpDriveSource } = await import('../src/drive/source.js')
            const folder = '14fqFOP40RMass1qK5nZSgu3ysnHW_bCg'
            const viaApi = await new ApiDriveSource(process.env.GOOGLE_API_KEY!).listFolder(folder)
            const viaPage = await new HttpDriveSource().listFolder(folder)
            const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
            assert.deepEqual(viaApi.sort(byName), viaPage.sort(byName))
        })
        it(
            'lists a batch of folders the same as one by one',
            { skip: (process.env.DRIVE_LIVE !== '1' || !process.env.DRIVE_ROOT) && 'set DRIVE_LIVE=1 and DRIVE_ROOT to run' },
            async () => {
                const api = new ApiDriveSource(process.env.GOOGLE_API_KEY!)
                const [version] = await api.listSubfolders(process.env.DRIVE_ROOT!)
                const songs = (await api.listSubfolders(version!.id)).slice(0, 5)
                const batch = await api.listFolders(songs.map((s) => s.id))
                const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)
                for (const song of songs)
                    assert.deepEqual(batch.get(song.id)!.sort(byName), (await api.listFolder(song.id)).sort(byName), song.name)
            },
        )
    },
)
