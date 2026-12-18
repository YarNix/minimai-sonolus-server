import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { DriveError, type Fetch, HttpDriveSource, normalizeModified, parseFolderView } from '../src/drive/source.js'
import { FIXTURES } from './support.js'

const NOW = new Date('2026-11-18T20:00:00Z')
const page = await readFile(join(FIXTURES, 'drive-folder.html'), 'utf8')

const reply =
    (status: number, body: string | Buffer = ''): Fetch =>
    async () =>
        new Response(body, { status })
const rejects = (promise: Promise<unknown>, retryable: boolean) =>
    assert.rejects(promise, (error: unknown) => error instanceof DriveError && error.retryable === retryable)

describe('parseFolderView', () => {
    it('reads the files of a real folder page', () =>
        assert.deepEqual(parseFolderView(page, NOW), [
            { id: '1N69GFAxPF5eJaOuyIhYHUsa_ReB4aKnI', name: 'bg.png', modified: '2023-08-08' },
            { id: '1UQ-wIew8FrMzOTS2_SQLU6edvVPU4uzR', name: 'maidata.txt', modified: '2024-05-29' },
            { id: '1hkOciP5PNH0e28yxAT4xYRoVnBNqcO6i', name: 'pv.mp4', modified: '2023-08-08' },
            { id: '1oI9BRU3atDw-5iy388ptWluZJavdVLCT', name: 'track.mp3', modified: '2023-08-08' },
        ]))

    it('decodes names and skips subfolders', () => {
        const entry = (id: string, href: string, name: string) =>
            `<div class="flip-entry" id="entry-${id}"><a href="${href}"><div class="flip-entry-title">${name}</div></a><div class="flip-entry-last-modified"><div>1/2/25</div></div></div>`
        const html =
            entry('a', 'https://drive.google.com/file/d/a/view', 'Rock &amp; Roll &#39;n&#x27;.txt') +
            entry('b', 'https://drive.google.com/drive/folders/b', 'sub')
        assert.deepEqual(parseFolderView(html, NOW), [{ id: 'a', name: "Rock & Roll 'n'.txt", modified: '2025-01-02' }])
        assert.deepEqual(parseFolderView(html, NOW, 'folder'), [{ id: 'b', name: 'sub', modified: '2025-01-02' }])
    })
})

describe('normalizeModified', () => {
    it('keeps a date stable as the display changes', () => {
        assert.equal(normalizeModified('11/3/25', NOW), '2025-11-03')
        assert.equal(normalizeModified('Nov 3', NOW), '2026-11-03')
    })
    it('keeps the minutes of a change made today, in Pacific time', () => {
        assert.equal(normalizeModified('9:05 AM', NOW), '2026-11-18T09:05')
        assert.equal(normalizeModified('12:30 PM', NOW), '2026-11-18T12:30')
        assert.equal(normalizeModified('12:30 AM', new Date('2026-11-19T07:00:00Z')), '2026-11-18T00:30')
    })
    it('passes anything else through', () => assert.equal(normalizeModified('yesterday', NOW), 'yesterday'))
})

describe('HttpDriveSource', () => {
    it('lists a folder', async () => {
        const urls: string[] = []
        const drive = new HttpDriveSource(
            async (url) => (urls.push(url), new Response(page)),
            () => NOW,
        )
        assert.equal((await drive.listFolder('abc')).length, 4)
        assert.match(urls[0]!, /embeddedfolderview\?id=abc/)
    })
    it('downloads bytes', async () => {
        const drive = new HttpDriveSource(reply(200, Buffer.from([1, 2, 3])))
        assert.deepEqual([...(await drive.download('x'))], [1, 2, 3])
    })
    it('marks rate limits, server errors and network failures retryable, and a 404 not', async () => {
        await rejects(new HttpDriveSource(reply(429)).download('x'), true)
        await rejects(new HttpDriveSource(reply(503)).listFolder('x'), true)
        await rejects(
            new HttpDriveSource(async () => {
                throw new TypeError('fetch failed')
            }).download('x'),
            true,
        )
        await rejects(new HttpDriveSource(reply(404)).download('x'), false)
    })
    it('refuses a page that is not a folder view', async () =>
        rejects(new HttpDriveSource(reply(200, '<html>Sign in</html>')).listFolder('x'), false))
})

describe('real Drive', { skip: process.env.DRIVE_LIVE !== '1' && 'set DRIVE_LIVE=1 to run' }, () => {
    it('lists and downloads a development song', async () => {
        const drive = new HttpDriveSource()
        const files = await drive.listFolder('14fqFOP40RMass1qK5nZSgu3ysnHW_bCg')
        const maidata = files.find((f) => f.name === 'maidata.txt')!
        assert.match((await drive.download(maidata.id)).toString('utf8'), /^&title=only my railgun/)
    })
})
