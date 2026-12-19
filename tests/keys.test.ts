import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { backgroundKey, bgmKey, buildKeyIndex, coverKey, dataKey, derivedPreviewKey, previewKey } from '../src/files/keys.js'
import { ingestSample } from './support.js'

const { catalog } = await ingestSample()
const song = (title: string) => catalog.songs.find((s) => s.title === title && s.charts.length > 0)!
const plain = song('Plain Song')

describe('source keys', () => {
    it('are 40 hex characters', () => assert.match(dataKey(plain, plain.charts[0]!), /^[0-9a-f]{40}$/))
    it('differ for every chart of a song', () => {
        const keys = plain.charts.map((c) => dataKey(plain, c))
        assert.equal(new Set(keys).size, keys.length)
    })
    it('are shared by two entries of one folder for the files they share', () => {
        const copy = { ...plain, songKey: 'plain-copy', zetarakuId: 'Plain Copy' }
        assert.equal(bgmKey(copy), bgmKey(plain))
        assert.equal(coverKey(copy), coverKey(plain))
        assert.equal(dataKey(copy, copy.charts[0]!), dataKey(plain, plain.charts[0]!))
    })
    it('change when the source file changes', () => {
        const touched = { ...plain, files: { ...plain.files, maidata: { ...plain.files.maidata, modified: 'later' } } }
        assert.notEqual(dataKey(touched, plain.charts[0]!), dataKey(plain, plain.charts[0]!))
        assert.equal(bgmKey(touched), bgmKey(plain))
    })
    it('exist for a background only when the song has a Drive cover, and differ from the cover', () => {
        assert.match(backgroundKey(plain) ?? '', /^[0-9a-f]{40}$/)
        assert.notEqual(backgroundKey(plain), coverKey(plain))
        const recovered = { ...plain, files: { ...plain.files, cover: { ...plain.files.cover!, modified: 'later' } } }
        assert.notEqual(backgroundKey(recovered), backgroundKey(plain))
        assert.equal(backgroundKey({ ...plain, files: { ...plain.files, cover: undefined } }), undefined)
    })
    it('exist for a preview only when the song has a demo point', () => {
        assert.ok(previewKey(plain))
        assert.equal(previewKey(song('おぐ')), undefined)
    })
    it('change for a preview with the preview length', () => {
        assert.notEqual(previewKey({ ...plain, demoLen: 20 }), previewKey(plain))
        assert.notEqual(previewKey({ ...plain, demoLen: undefined }), previewKey(plain))
        assert.notEqual(derivedPreviewKey('k', 12.5, 14.3), derivedPreviewKey('k', 12.5))
    })
})

describe('buildKeyIndex', () => {
    it('lists each file once, shared files included once', () => {
        const index = buildKeyIndex(catalog)
        const backgrounds = [...index.values()].filter((r) => r.kind === 'background_image')
        assert.equal(backgrounds.length, new Set(catalog.songs.map(backgroundKey).filter(Boolean)).size)
        assert.equal(index.size - backgrounds.length, 22)
        const copy = { ...catalog.songs[0]!, songKey: 'copy', zetarakuId: 'Copy' }
        assert.equal(buildKeyIndex({ ...catalog, songs: [...catalog.songs, copy] }).size, index.size, 'a shared file once')
    })
})
