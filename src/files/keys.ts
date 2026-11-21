import { createHash } from 'node:crypto'

import type { Catalog, Chart, Song } from '../catalog/schema.js'

export const KINDS = ['data', 'bgm', 'preview', 'cover'] as const
export type Kind = (typeof KINDS)[number]

export const RECIPES = { converter: '2', audio: '1', preview: '1', thumbnail: '2' }

/** What a key hashes: the kind, the source files' ids and modified times, and the recipe. */
export type KeyInputs = (string | number)[]

const hashOf = (inputs: KeyInputs) => createHash('sha1').update(inputs.join('|')).digest('hex')

const dataInputs = (song: Song, chart: Chart): KeyInputs => ['data', song.files.maidata.id, song.files.maidata.modified, chart.inote, RECIPES.converter]

const bgmInputs = (song: Song): KeyInputs => ['bgm', song.files.track.id, song.files.track.modified, RECIPES.audio]

const previewInputs = (song: Song): KeyInputs | undefined =>
    song.demoSeek === undefined
        ? undefined
        : ['preview', song.files.track.id, song.files.track.modified, song.files.maidata.id, song.files.maidata.modified, song.demoSeek, RECIPES.preview]

const coverInputs = (song: Song): KeyInputs | undefined =>
    song.files.cover && ['cover', song.files.cover.id, song.files.cover.modified, RECIPES.thumbnail]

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

/** Every key the catalog serves, once each, with its inputs; a data key with its level name. */
export const catalogKeys = (catalog: Catalog) => {
    const keys = new Map<string, { kind: Kind; key: string; inputs: KeyInputs; levelName?: string }>()
    const add = (kind: Kind, inputs: KeyInputs | undefined, levelName?: string) => {
        if (!inputs) return
        const key = hashOf(inputs)
        if (!keys.has(key)) keys.set(key, { kind, key, inputs, levelName })
    }
    for (const song of catalog.songs) {
        add('bgm', bgmInputs(song))
        add('preview', previewInputs(song))
        add('cover', coverInputs(song))
        for (const chart of song.charts) add('data', dataInputs(song, chart), chart.name)
    }
    return [...keys.values()]
}

export type BuildRequest = { kind: Kind; key: string; song: Song; chart?: Chart }

export const objectName = (kind: Kind, k: string) => `${kind}/${k}`

export const buildKeyIndex = (catalog: Catalog) => {
    const index = new Map<string, BuildRequest>()
    for (const song of catalog.songs) {
        const shared: [Kind, string | undefined][] = [
            ['bgm', bgmKey(song)],
            ['preview', previewKey(song)],
            ['cover', coverKey(song)],
        ]
        for (const [kind, k] of shared) if (k) index.set(objectName(kind, k), { kind, key: k, song })
        for (const chart of song.charts) {
            const k = dataKey(song, chart)
            index.set(objectName('data', k), { kind: 'data', key: k, song, chart })
        }
    }
    return index
}
