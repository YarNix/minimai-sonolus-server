// Audio through ffmpeg: tracks re-encoded to MP3 and previews cut from them. ffmpeg reads and writes temp
// files rather than pipes, so it can seek in the input and finish the output's headers.
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { AudioTools } from './builders.js'

/** As the engine's tool encodes MP3 (minimai/tools/audio.py). */
const MP3 = ['-codec:a', 'libmp3lame', '-q:a', '2', '-f', 'mp3']
/** Previews at a constant 128 kbps: the app fetches one each time a level's details open, so they stay small. */
export const PREVIEW_KBPS = 128
const PREVIEW_MP3 = ['-codec:a', 'libmp3lame', '-b:a', `${PREVIEW_KBPS}k`, '-f', 'mp3']
export const PREVIEW_SECONDS = 30
export const PREVIEW_FADE_SECONDS = 3
/** ffmpeg jobs at once; each uses a core. */
const MAX_JOBS = 2

const limiter = (max: number) => {
    let running = 0
    const waiting: (() => void)[] = []
    return async <T>(task: () => Promise<T>): Promise<T> => {
        if (running >= max) await new Promise<void>((resolve) => waiting.push(resolve))
        running++
        try {
            return await task()
        } finally {
            running--
            waiting.shift()?.()
        }
    }
}

export const createFfmpeg = (exe = 'ffmpeg'): AudioTools => {
    const limit = limiter(MAX_JOBS)
    const run = (input: Buffer, ext: string, args: string[], encode = MP3) =>
        limit(async () => {
            const dir = await mkdtemp(join(tmpdir(), 'minimai-ffmpeg-'))
            try {
                const source = join(dir, `in.${ext.replace(/[^a-z0-9]/gi, '') || 'bin'}`)
                const target = join(dir, 'out.mp3')
                await writeFile(source, input)
                await new Promise<void>((resolve, reject) =>
                    execFile(
                        exe,
                        [
                            '-hide_banner',
                            '-loglevel',
                            'error',
                            '-nostdin',
                            ...args.flatMap((a) => (a === '$IN' ? [source] : [a])),
                            '-vn',
                            ...encode,
                            '-y',
                            target,
                        ],
                        (error, _stdout, stderr) =>
                            error ? reject(new Error(`ffmpeg failed: ${stderr.trim().split('\n').at(-1) || error.message}`)) : resolve(),
                    ),
                )
                return await readFile(target)
            } finally {
                await rm(dir, { recursive: true, force: true })
            }
        })

    return {
        toMp3: (track, ext) => run(track, ext, ['-i', '$IN']),
        preview: (track, ext, seek) =>
            run(
                track,
                ext,
                [
                    '-ss',
                    String(Math.max(0, seek)),
                    '-t',
                    String(PREVIEW_SECONDS),
                    '-i',
                    '$IN',
                    '-af',
                    `afade=t=out:st=${PREVIEW_SECONDS - PREVIEW_FADE_SECONDS}:d=${PREVIEW_FADE_SECONDS}`,
                ],
                PREVIEW_MP3,
            ),
        encodePreview: (clip, ext) => run(clip, ext, ['-i', '$IN'], PREVIEW_MP3),
    }
}

/** Whether `exe` runs, for skipping tests on a machine without ffmpeg. */
export const hasFfmpeg = (exe = 'ffmpeg') =>
    new Promise<boolean>((resolve) => execFile(exe, ['-hide_banner', '-version'], (error) => resolve(!error)))
