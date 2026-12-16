import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ResilientDriveSource } from '../src/drive/resilient.js'
import { DriveError, type DriveSource } from '../src/drive/source.js'
import { fixtureDrive } from './support.js'

const scripted = (steps: (() => Promise<Buffer>)[]): DriveSource & { calls: number } => {
    const source = {
        calls: 0,
        listFolder: async () => [],
        download: async () => {
            const step = steps[Math.min(source.calls++, steps.length - 1)]!
            return step()
        },
    }
    return source
}
const fail = (retryable: boolean) => async () => Promise.reject(new DriveError('nope', retryable))
const ok =
    (text = 'file') =>
    async () =>
        Buffer.from(text)

describe('FolderDriveSource', () => {
    it('lists a folder with ids and modified times', async () => {
        const files = await fixtureDrive().listFolder('f-plain')
        assert.deepEqual(files.map((f) => f.name).sort(), ['bg.jpg', 'maidata.txt', 'pv.mp4', 'track.mp3'])
        assert.equal(files[0]?.id.startsWith('f-plain/'), true)
    })
    it('fails clearly for a missing folder', async () => assert.rejects(fixtureDrive().listFolder('nope'), /no such folder/))
    it('lists folders apart from files', async () => {
        const folders = await fixtureDrive().listSubfolders('')
        assert.ok(folders.some((f) => f.id === 'f-plain' && f.name === 'f-plain'))
        assert.equal(
            (await fixtureDrive().listFolder('')).some((f) => f.name === 'f-plain'),
            false,
        )
    })
})

describe('ResilientDriveSource', () => {
    it('retries with 1, 4 and 16 second waits', async () => {
        const waits: number[] = []
        const inner = scripted([fail(true), fail(true), fail(true), ok('late')])
        const drive = new ResilientDriveSource(inner, { sleep: async (ms) => void waits.push(ms) })
        assert.equal((await drive.download('x')).toString(), 'late')
        assert.deepEqual(waits, [1000, 4000, 16000])
    })
    it('gives up after the last wait', async () => {
        const inner = scripted([fail(true)])
        const drive = new ResilientDriveSource(inner, { sleep: async () => {} })
        await assert.rejects(drive.download('x'), /nope/)
        assert.equal(inner.calls, 4)
    })
    it('does not retry a failure that is not retryable', async () => {
        const inner = scripted([fail(false)])
        await assert.rejects(new ResilientDriveSource(inner, { sleep: async () => {} }).download('x'))
        assert.equal(inner.calls, 1)
    })
    it('treats an HTML page as a failure and retries it', async () => {
        const inner = scripted([ok('<!DOCTYPE html><html>quota</html>'), ok('real bytes')])
        const drive = new ResilientDriveSource(inner, { sleep: async () => {} })
        assert.equal((await drive.download('x')).toString(), 'real bytes')
        assert.equal(inner.calls, 2)
    })
    it('runs at most 3 downloads at once', async () => {
        let active = 0
        let peak = 0
        const inner: DriveSource = {
            listFolder: async () => [],
            download: async () => {
                peak = Math.max(peak, ++active)
                await new Promise((r) => setTimeout(r, 10))
                active--
                return Buffer.from('x')
            },
        }
        const drive = new ResilientDriveSource(inner)
        await Promise.all(Array.from({ length: 10 }, (_, i) => drive.download(String(i))))
        assert.equal(peak, 3)
    })
})
