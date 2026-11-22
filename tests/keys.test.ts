import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { bgmKey, buildKeyIndex, coverKey, dataKey, previewKey } from '../src/files/keys.js'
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
    it('differ for two entries that share a folder, because their chart numbers differ', () => {
        const [a, b] = catalog.songs.filter((s) => s.folderId === 'f-shared')
        assert.ok(a && b)
        assert.notEqual(dataKey(a, a.charts[0]!), dataKey(b, b.charts[0]!))
        assert.equal(bgmKey(a), bgmKey(b))
        assert.equal(coverKey(a), coverKey(b))
    })
    it('change when the source file changes', () => {
        const touched = { ...plain, files: { ...plain.files, maidata: { ...plain.files.maidata, modified: 'later' } } }
        assert.notEqual(dataKey(touched, plain.charts[0]!), dataKey(plain, plain.charts[0]!))
        assert.equal(bgmKey(touched), bgmKey(plain))
    })
    it('exist for a preview only when the song has a demo point', () => {
        assert.ok(previewKey(plain))
        assert.equal(previewKey(song('おぐ')), undefined)
    })
})

describe('buildKeyIndex', () => {
    it('lists each file once, shared files included once', () => assert.equal(buildKeyIndex(catalog).size, 19))
})
