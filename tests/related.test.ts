import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SECTION_SIZE, baseTitle, createRelations, hardest } from '../src/catalog/related.js'
import { type Chart, type Song, slotOf } from '../src/catalog/schema.js'
import { type Entry, toEntries } from '../src/catalog/search.js'

// Charts by &inote_N: Easy 1, Basic 2 to Re:Master 6, utage 7.
const chart = (inote: number, level: string, designer?: string): Chart => ({
    slot: slotOf(inote),
    inote,
    name: `c${inote}`,
    level,
    designer,
})
const song = (title: string, type: Song['type'], charts: Chart[], extra: Partial<Song> = {}): Song => ({
    songKey: `${title}-${type}`,
    zetarakuId: title,
    title,
    artist: 'Artist',
    type,
    folderId: title,
    files: { maidata: { id: 'm', modified: '2024-01-01', ext: 'txt' }, track: { id: 't', modified: '2024-01-01', ext: 'mp3' } },
    addedAt: '2026-01-01',
    status: 'available',
    charts: charts.map((c) => ({ ...c, name: `${title}-${type}-${c.inote}` })),
    ...extra,
})
const label = (e: Entry) => `${e.song.title} ${e.chart.level}`

// Version names are the test's own: only whether two songs share one matters.
const VERSION = 'Version B'
const OTHER_VERSION = 'Version A'

const std = song('幻想のサテライト', 'std', [
    chart(1, '1'),
    chart(2, '3'),
    chart(3, '7'),
    chart(4, '10', 'Kazuki'),
    chart(5, '12+', 'Kazuki'),
])
const dx = song('幻想のサテライト [DX]', 'dx', [chart(2, '4'), chart(3, '8'), chart(4, '11'), chart(5, '13'), chart(6, '13+')])
const zo = song('[蔵] 幻想のサテライト', 'utage', [{ ...chart(7, '13?'), label: '【蔵】' }])
const hana = song('[花] 幻想のサテライト', 'utage', [{ ...chart(7, '12?'), label: '【花】' }])
const other = song('Other Song', 'dx', [chart(2, '5'), chart(5, '12', 'Kazuki')], {
    artist: 'Artist',
    version: VERSION,
    releaseDate: '2026-10-29',
})
const older = song('Older Song', 'std', [chart(5, '11')], { artist: 'Someone', version: VERSION, releaseDate: '2026-10-02' })
const utageNew = song('[宴] New', 'utage', [chart(7, '14?')], { version: VERSION, releaseDate: '2026-11-01' })
const elsewhere = song('Elsewhere', 'dx', [chart(5, '10')], { artist: 'Someone', version: OTHER_VERSION, releaseDate: '2026-11-02' })
const entries = toEntries([std, dx, zo, hana, other, older, utageNew, elsewhere])
const relations = createRelations(entries)
const at = (s: Song, inote: number) => entries.find((e) => e.song === s && e.chart.inote === inote)!

describe('baseTitle', () => {
    it('drops the DX suffix, utage kinds in front and variants behind', () => {
        assert.equal(baseTitle(dx), '幻想のサテライト')
        assert.equal(baseTitle({ title: '[宴 NO.3] Garakuta Doll Play', type: 'utage' }), 'Garakuta Doll Play')
        assert.equal(baseTitle({ title: '[協] 青春コンプレックス [1P] [EASY]', type: 'utage' }), '青春コンプレックス')
    })
    it('keeps a leading tag that is part of a song title', () => assert.equal(baseTitle({ title: '[X]', type: 'std' }), '[X]'))
})

describe('related levels', () => {
    it('lists the other difficulties hardest first', () =>
        assert.deepEqual(relations.related(at(std, 4), 1).otherDifficulties.map(label), [
            '幻想のサテライト 12+',
            '幻想のサテライト 7',
            '幻想のサテライト 3',
            '幻想のサテライト 1',
        ]))
    it('lists the other versions at the same difficulty, then the utage charts', () =>
        assert.deepEqual(relations.related(at(std, 4), 1).otherVersions.map(label), [
            '幻想のサテライト [DX] 11',
            '[花] 幻想のサテライト 12?',
            '[蔵] 幻想のサテライト 13?',
        ]))
    it('falls back to the closest difficulty of a version without that one: Master for Re:Master, Basic for Easy', () => {
        assert.deepEqual(relations.related(at(dx, 6), 1).otherVersions.map(label)[0], '幻想のサテライト 12+')
        assert.deepEqual(relations.related(at(std, 1), 1).otherVersions.map(label)[0], '幻想のサテライト [DX] 4')
    })
    it('lists the Easy chart among the other difficulties, last', () =>
        assert.deepEqual(relations.related(at(std, 2), 1).otherDifficulties.map(label).at(-1), '幻想のサテライト 1'))
    it("gives an utage chart its variants as other difficulties and the song's STD and DX at their hardest as other versions", () => {
        const related = relations.related(at(zo, 7), 1)
        assert.deepEqual(related.otherDifficulties.map(label), ['[花] 幻想のサテライト 12?'])
        assert.deepEqual(related.otherVersions.map(label), ['幻想のサテライト 12+', '幻想のサテライト [DX] 13+'])
    })
    it('takes the same artist and designer from other songs only', () => {
        const related = relations.related(at(std, 5), 1)
        assert.deepEqual(
            related.sameArtist.map(label).toSorted(),
            ['Other Song 12', '[宴] New 14?'],
            'not the DX version or the utage of the same song',
        )
        assert.deepEqual(related.sameDesigner.map(label), ['Other Song 12'])
    })
    it('has no same-designer charts when the designer is unknown', () =>
        assert.deepEqual(relations.related(at(std, 2), 1).sameDesigner, []))
    it(`picks ${SECTION_SIZE} random songs at their hardest, never the song itself`, () => {
        const random = relations.related(at(std, 2), 1).random
        assert.equal(new Set(random.map((e) => e.song)).size, SECTION_SIZE)
        assert.ok(random.every((e) => e.song !== std && e.chart === hardest(e.song)))
    })
})

describe('level sections', () => {
    it('picks random songs, each at its hardest chart', () => {
        const picked = relations.randomSongs(3)
        assert.equal(new Set(picked.map((e) => e.song)).size, SECTION_SIZE)
        for (const e of picked) assert.equal(e.chart, hardest(e.song))
    })
    it('lists the newest releases of a version, never utage or another version, each at its hardest', () => {
        assert.deepEqual(relations.newest(VERSION).map(label), ['Other Song 12', 'Older Song 11'])
        assert.deepEqual(relations.newest(OTHER_VERSION).map(label), ['Elsewhere 10'])
    })
})
