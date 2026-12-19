import type { SourceCache } from './sources.js'
import type { Thumbnailer } from './thumbnail.js'
import type { Backgrounder } from './background.js'
import type { BuildRequest, BuilderName } from './keys.js'

export type Built = { body: Buffer; contentType: string }
/** A builder for each kind of built file; the file route picks one by kind (`builderOf`: `level_bgm` is `bgm`). */
export type Builders = Record<BuilderName, (request: BuildRequest) => Promise<Built>>
/** `bpm` is the song's, for the count-in; `&wholebpm` only without it. */
export type Converter = (maidata: string, inote: number, bpm?: number) => Promise<Buffer>

export class NotImplementedError extends Error {}

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' }

/** Audio work the track and preview builders need (ffmpeg's in src/files/ffmpeg.ts). */
export type AudioTools = {
    /** The track (any format ffmpeg reads) as MP3. */
    toMp3: (track: Buffer, ext: string) => Promise<Buffer>
    /** A clip `length` seconds long (`PREVIEW_SECONDS` without one) from `seek` seconds into the track, fading out at its end, as MP3. */
    preview: (track: Buffer, ext: string, seek: number, length?: number) => Promise<Buffer>
    /** A whole clip (an uploaded preview) in the previews' encoding, not cut. */
    encodePreview: (clip: Buffer, ext: string) => Promise<Buffer>
}

export type BuildTools = { audio?: AudioTools; thumbnail?: Thumbnailer; background?: Backgrounder }

/**
 * Without `audio` (ffmpeg), tracks other than MP3 and all previews fail to build; without `thumbnail`, covers are
 * served as Drive has them; without `background`, backgrounds fail to build.
 */
export const createBuilders = (sources: SourceCache, convert: Converter, { audio, thumbnail, background }: BuildTools = {}): Builders => ({
    data: async ({ song, chart }) => {
        if (!chart) throw new Error('data request without a chart')
        const text = (await sources.get(song.files.maidata)).toString('utf8')
        return { body: await convert(text, chart.inote, song.bpm), contentType: 'application/octet-stream' }
    },
    bgm: async ({ song }) => {
        const { ext } = song.files.track
        if (ext === 'mp3') return { body: await sources.get(song.files.track), contentType: 'audio/mpeg' }
        if (!audio) throw new NotImplementedError(`re-encoding ${ext} to mp3 needs ffmpeg (FFMPEG)`)
        return { body: await audio.toMp3(await sources.get(song.files.track), ext), contentType: 'audio/mpeg' }
    },
    preview: async ({ song }) => {
        if (song.demoSeek === undefined) throw new Error(`${song.songKey} has no preview start`)
        if (!audio) throw new NotImplementedError('previews need ffmpeg (FFMPEG)')
        const { ext } = song.files.track
        return {
            body: await audio.preview(await sources.get(song.files.track), ext, song.demoSeek, song.demoLen),
            contentType: 'audio/mpeg',
        }
    },
    cover: async ({ song }) => {
        const cover = song.files.cover
        if (!cover) throw new Error(`${song.songKey} has no cover file`)
        const image = await sources.get(cover)
        if (thumbnail) return { body: await thumbnail(image), contentType: 'image/jpeg' }
        return { body: image, contentType: IMAGE_TYPES[cover.ext] ?? 'application/octet-stream' }
    },
    background: async ({ song }) => {
        const cover = song.files.cover
        if (!cover) throw new Error(`${song.songKey} has no cover file`)
        if (!background) throw new NotImplementedError('backgrounds need an image tool (background)')
        return { body: await background(await sources.get(cover)), contentType: 'image/png' }
    },
})
