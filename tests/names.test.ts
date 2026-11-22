import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { makeLevelName, makeSongKey, matchPrevious, slugify } from '../src/catalog/names.js'
import type { SongRow } from '../src/ingest/rows.js'
import { readJson } from './support.js'

describe('slugify', () => {
    it('falls back for titles with no Latin characters', () => assert.equal(slugify('∀'), 'song'))
    it('folds fullwidth Latin', () => assert.equal(slugify('ｉｓｏｐｈｏｔｅ'), 'isophote'))
    it('drops slashes and punctuation', () => assert.equal(slugify('1/3の純情な感情'), '1-3'))
    it('caps the length without a trailing dash', () => {
        const slug = slugify('False Amber (from the Black Bazaar, Or by A Kervan Trader from the Lands Afar)')
        assert.ok(slug.length <= 40)
        assert.ok(!slug.endsWith('-'))
    })
})

describe('names for the 20 development songs', async () => {
    const rows = await readJson<SongRow[]>('dev-songs.rows.json')
    const songs = rows.map((r) => ({
        r,
        songKey: makeSongKey(r.zetarakuId, r.title, r.romanizedTitle),
        charts: r.levels.flatMap((level, index) => (level ? [{ slot: index + 1, level }] : [])),
    }))

    it('gives every song a distinct, URL-safe key', () => {
        const keys = songs.map((s) => s.songKey)
        assert.equal(new Set(keys).size, rows.length)
        for (const key of keys) assert.match(key, /^[a-z0-9]+(-[a-z0-9]+)*$/)
    })

    it('gives every level a distinct, URL-safe name of a sane length', () => {
        const names = songs.flatMap((s) => s.charts.map((c) => makeLevelName({ songKey: s.songKey, charts: s.charts as never }, c.slot)))
        assert.equal(new Set(names).size, names.length)
        for (const name of names) {
            assert.match(name, /^[a-z0-9-]+$/)
            assert.ok(name.length <= 64, name)
        }
    })

    it('tells the standard and DX versions apart', () => {
        const [standard, dx] = rows.filter((r) => r.zetarakuId === '君の知らない物語')
        assert.ok(standard && dx)
        assert.notEqual(makeSongKey(standard.zetarakuId, standard.title), makeSongKey(dx.zetarakuId, dx.title))
    })
})

describe('matchPrevious', () => {
    const previous = [
        { zetarakuId: 'A', title: 'A', folderId: 'f1', songKey: 'a-1', addedAt: 't0' },
        { zetarakuId: 'B', title: 'B', folderId: 'f2', songKey: 'b-1', addedAt: 't0' },
    ]
    it('matches by identity pair', () => assert.equal(matchPrevious({ zetarakuId: 'A', title: 'A', folderId: 'new' }, previous)?.songKey, 'a-1'))
    it('keeps the key when only the title changed in a re-upload of the same folder', () =>
        assert.equal(matchPrevious({ zetarakuId: 'B', title: 'B (renamed)', folderId: 'f2' }, previous)?.songKey, 'b-1'))
    it('does not match a stranger', () => assert.equal(matchPrevious({ zetarakuId: 'C', title: 'C', folderId: 'f9' }, previous), undefined))
})
