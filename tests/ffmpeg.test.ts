import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { PREVIEW_KBPS, PREVIEW_SECONDS, createFfmpeg, hasFfmpeg } from '../src/files/ffmpeg.js'

const available = await hasFfmpeg()

const ffmpeg = (args: string[]) =>
    new Promise<string>((resolve, reject) =>
        execFile('ffmpeg', ['-hide_banner', ...args], (error, _out, err) => (error ? reject(error) : resolve(err))),
    )

/** A sine tone `seconds` long, in `ext`. */
const tone = async (seconds: number, ext: string) => {
    const dir = await mkdtemp(join(tmpdir(), 'tone-'))
    const file = join(dir, `tone.${ext}`)
    await ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, '-y', file])
    const bytes = await readFile(file)
    await rm(dir, { recursive: true, force: true })
    return bytes
}

/** The duration ffmpeg reads from an MP3, in seconds. */
const duration = async (mp3: Buffer) => {
    const dir = await mkdtemp(join(tmpdir(), 'probe-'))
    const file = join(dir, 'a.mp3')
    await writeFile(file, mp3)
    const log = await ffmpeg(['-i', file, '-f', 'null', '-']).finally(() => rm(dir, { recursive: true, force: true }))
    const [, h, m, s] = [...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1) ?? []
    return Number(h) * 3600 + Number(m) * 60 + Number(s)
}

const isMp3 = (bytes: Buffer) => bytes.subarray(0, 3).toString('latin1') === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)

describe('ffmpeg', { skip: available ? false : 'ffmpeg is not on PATH' }, () => {
    const tools = createFfmpeg()

    it('re-encodes an ogg track to MP3 of the same length', async () => {
        const mp3 = await tools.toMp3(await tone(5, 'ogg'), 'ogg')
        assert.ok(isMp3(mp3))
        assert.ok(Math.abs((await duration(mp3)) - 5) < 0.2)
    })
    it(`cuts a ${PREVIEW_SECONDS} s preview from the start given`, async () => {
        const mp3 = await tools.preview(await tone(45, 'mp3'), 'mp3', 10)
        assert.ok(isMp3(mp3))
        assert.ok(Math.abs((await duration(mp3)) - PREVIEW_SECONDS) < 0.2)
        const expected = (PREVIEW_KBPS * 1000 * PREVIEW_SECONDS) / 8
        assert.ok(Math.abs(mp3.length - expected) < expected * 0.05, `${mp3.length} B at ${PREVIEW_KBPS} kbps`)
    })
    it('cuts a preview of the length given', async () => {
        assert.ok(Math.abs((await duration(await tools.preview(await tone(45, 'mp3'), 'mp3', 10, 14.3))) - 14.3) < 0.2)
    })
    it('cuts a preview shorter than the fade', async () => {
        assert.ok(Math.abs((await duration(await tools.preview(await tone(10, 'mp3'), 'mp3', 1, 2))) - 2) < 0.2)
    })
    it('ends a preview early when the track does', async () => {
        assert.ok(Math.abs((await duration(await tools.preview(await tone(12, 'ogg'), 'ogg', 4))) - 8) < 0.2)
    })
    it('says why when ffmpeg cannot read the track', async () => {
        await assert.rejects(tools.toMp3(Buffer.from('not audio'), 'ogg'), /^Error: ffmpeg failed/)
    })
})
