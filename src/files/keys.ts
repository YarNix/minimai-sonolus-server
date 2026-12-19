import { createHash } from 'node:crypto'

import type { Catalog, Chart, Song } from '../catalog/schema.js'

/**
 * The files built from the catalog, by kind, each with the builder that makes it. A file's kind is `<type>_<item>`,
 * and it is stored and served at `<type>/<item>/<key>` (`/files/` in front for the URL): `level_data` at
 * `level/data/<key>`. A song's background image is `background_image`; a replay's files are `replay_data` and
 * `replay_configuration`.
 */
const BUILDER_OF = {
    level_data: 'data',
    level_bgm: 'bgm',
    level_preview: 'preview',
    level_cover: 'cover',
    background_image: 'background',
} as const
export type Kind = keyof typeof BUILDER_OF
export type BuilderName = (typeof BUILDER_OF)[Kind]
export const KINDS = Object.keys(BUILDER_OF) as Kind[]
export const builderOf = (kind: Kind): BuilderName => BUILDER_OF[kind]

export const RECIPES = { converter: '2', audio: '1', preview: '2', thumbnail: '2', background: '1' }

/** What a key hashes: the item, the source files' ids and modified times, and the recipe. */
export type KeyInputs = (string | number)[]

const hashOf = (inputs: KeyInputs) => createHash('sha1').update(inputs.join('|')).digest('hex')

/**
 * A preview's length is in its key only when the song sets one, so previews of songs without one keep their keys.
 */
const lengthInput = (demoLen: number | undefined): KeyInputs => (demoLen === undefined ? [] : [`len${demoLen}`])

/**
 * A preview cut from an admin's music upload (`bgmKey`, the upload's key) at the song's demo seek. It is the song's
 * preview override until the admin uploads a preview of their own, and goes when the music upload is reverted.
 */
export const derivedPreviewKey = (bgmKey: string, demoSeek: number, demoLen?: number) =>
    hashOf(['preview', bgmKey, demoSeek, ...lengthInput(demoLen), RECIPES.preview])

/** A background made from an admin's cover upload (`coverKey`, the upload's key); it goes with the upload. */
export const derivedBackgroundKey = (coverKey: string) => hashOf(['background', coverKey, RECIPES.background])

const dataInputs = (song: Song, chart: Chart): KeyInputs => [
    'data',
    song.files.maidata.id,
    song.files.maidata.modified,
    chart.inote,
    RECIPES.converter,
]

const bgmInputs = (song: Song): KeyInputs => ['bgm', song.files.track.id, song.files.track.modified, RECIPES.audio]

const previewInputs = (song: Song): KeyInputs | undefined =>
    song.demoSeek === undefined
        ? undefined
        : [
              'preview',
              song.files.track.id,
              song.files.track.modified,
              song.files.maidata.id,
              song.files.maidata.modified,
              song.demoSeek,
              ...lengthInput(song.demoLen),
              RECIPES.preview,
          ]

const coverInputs = (song: Song): KeyInputs | undefined =>
    song.files.cover && ['cover', song.files.cover.id, song.files.cover.modified, RECIPES.thumbnail]

const backgroundInputs = (song: Song): KeyInputs | undefined =>
    song.files.cover && ['background', song.files.cover.id, song.files.cover.modified, RECIPES.background]

export const dataKey = (song: Song, chart: Chart) => hashOf(dataInputs(song, chart))
export const bgmKey = (song: Song) => hashOf(bgmInputs(song))
export const previewKey = (song: Song) => {
    const inputs = previewInputs(song)
    return inputs && hashOf(inputs)
}
export const coverKey = (song: Song) => {
    const inputs = coverInputs(song)
    return inputs && hashOf(inputs)
}
/** The song's background, made from its Drive cover; none without one. */
export const backgroundKey = (song: Song) => {
    const inputs = backgroundInputs(song)
    return inputs && hashOf(inputs)
}

export type BuildRequest = { kind: Kind; key: string; song: Song; chart?: Chart }

/** Where a file of any kind is stored, and served under `/files/`: `<type>/<item>/<key>`. */
export const objectName = (kind: string, key: string) => `${kind.replace('_', '/')}/${key}`

export const buildKeyIndex = (catalog: Catalog) => {
    const index = new Map<string, BuildRequest>()
    for (const song of catalog.songs) {
        const shared: [Kind, string | undefined][] = [
            ['level_bgm', bgmKey(song)],
            ['level_preview', previewKey(song)],
            ['level_cover', coverKey(song)],
            ['background_image', backgroundKey(song)],
        ]
        for (const [kind, k] of shared) if (k) index.set(objectName(kind, k), { kind, key: k, song })
        for (const chart of song.charts) {
            const k = dataKey(song, chart)
            index.set(objectName('level_data', k), { kind: 'level_data', key: k, song, chart })
        }
    }
    return index
}
