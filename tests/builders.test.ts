import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { type AudioTools, NotImplementedError, createBuilders } from '../src/files/builders.js'
import type { Kind } from '../src/files/keys.js'
import { ingestSample } from './support.js'

const { catalog, sources } = await ingestSample()
const song = (title: string) => catalog.songs.find((s) => s.title === title)!
const request = (kind: Kind, s: (typeof catalog.songs)[number]) => ({ kind, key: 'k', song: s })
const convert = async () => Buffer.from('level')
const calls: string[] = []
const audio: AudioTools = {
    toMp3: async (_track, ext) => (calls.push(`mp3 ${ext}`), Buffer.from('mp3')),
    preview: async (_track, ext, seek, length) => (calls.push(`preview ${ext} ${seek} ${length ?? '-'}`), Buffer.from('preview')),
    encodePreview: async (_clip, ext) => (calls.push(`encode ${ext}`), Buffer.from('preview')),
}

describe('audio builders', () => {
    const ogg = song('おぐ')
    const plain = song('Plain Song')

    it('serves an MP3 track as it is and re-encodes the rest', async () => {
        const builders = createBuilders(sources, convert, { audio })
        assert.equal((await builders.bgm(request('level_bgm', plain))).contentType, 'audio/mpeg')
        assert.deepEqual(calls, [])
        assert.equal((await builders.bgm(request('level_bgm', ogg))).body.toString(), 'mp3')
        assert.deepEqual(calls, [`mp3 ${ogg.files.track.ext}`])
    })
    it('cuts the preview from the preview start, at the preview length when the song has one', async () => {
        calls.length = 0
        const builders = createBuilders(sources, convert, { audio })
        assert.equal(
            (await builders.preview(request('level_preview', { ...plain, demoSeek: 12.5, demoLen: 14 }))).body.toString(),
            'preview',
        )
        await builders.preview(request('level_preview', { ...plain, demoSeek: 12.5, demoLen: undefined }))
        assert.deepEqual(calls, [`preview ${plain.files.track.ext} 12.5 14`, `preview ${plain.files.track.ext} 12.5 -`])
    })
    it('fails without ffmpeg', async () => {
        const builders = createBuilders(sources, convert)
        await assert.rejects(builders.bgm(request('level_bgm', ogg)), NotImplementedError)
        await assert.rejects(builders.preview(request('level_preview', { ...plain, demoSeek: 1 })), NotImplementedError)
    })
})

describe('cover builder', () => {
    const plain = song('Plain Song')
    const original = () => sources.get(plain.files.cover!)

    it('serves the thumbnail as JPEG', async () => {
        const thumbnail = async (image: Buffer) => Buffer.concat([Buffer.from('thumb:'), image])
        const built = await createBuilders(sources, convert, { thumbnail }).cover(request('level_cover', plain))
        assert.deepEqual(built, { body: Buffer.concat([Buffer.from('thumb:'), await original()]), contentType: 'image/jpeg' })
    })
    it('serves the cover as Drive has it without a thumbnailer', async () =>
        assert.deepEqual((await createBuilders(sources, convert).cover(request('level_cover', plain))).body, await original()))
})

describe('background builder', () => {
    const plain = song('Plain Song')

    it('makes the background from the Drive cover, as PNG', async () => {
        const background = async (image: Buffer) => Buffer.concat([Buffer.from('bg:'), image])
        const built = await createBuilders(sources, convert, { background }).background(request('background_image', plain))
        assert.deepEqual(built, {
            body: Buffer.concat([Buffer.from('bg:'), await sources.get(plain.files.cover!)]),
            contentType: 'image/png',
        })
    })
    it('fails without an image tool, and for a song without a cover', async () => {
        await assert.rejects(createBuilders(sources, convert).background(request('background_image', plain)), NotImplementedError)
        const background = async (image: Buffer) => image
        await assert.rejects(
            createBuilders(sources, convert, { background }).background(
                request('background_image', { ...plain, files: { ...plain.files, cover: undefined } }),
            ),
            /no cover/,
        )
    })
})
