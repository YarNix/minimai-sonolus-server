import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
    DEFAULT_QUERY,
    compareLevels,
    paginate,
    parseRating,
    runQuery,
    visibleSongs,
    shuffle,
    toEntries,
    withLevelOverrides,
} from '../src/catalog/search.js'
import { ingestSample } from './support.js'

const { catalog } = await ingestSample()
const entries = toEntries(catalog.songs)
const texts = new WeakMap()
const run = (patch: Partial<typeof DEFAULT_QUERY>, seed = 0) => runQuery(entries, { ...DEFAULT_QUERY, ...patch }, texts, seed)
const titles = (list: typeof entries) => list.map((e) => `${e.song.title}/${e.chart.level}`)

describe('parseRating', () => {
    it('follows the engine tool', () => {
        assert.equal(parseRating('13'), 13)
        assert.equal(parseRating('13+'), 13)
        assert.equal(parseRating('13.7'), 13.7)
        assert.equal(parseRating('12?'), 12)
        assert.equal(parseRating('*'), 0)
    })
})

describe('search', () => {
    it('has one entry per available chart', () => assert.equal(entries.length, 11))
    it('matches aliases', () => assert.equal(run({ keywords: 'ps' }).length, 5))
    it('matches the romanized title and the original', () => {
        assert.equal(run({ keywords: 'ogu' }).length, 2)
        assert.equal(run({ keywords: 'おぐ' }).length, 2)
    })
    it('needs every keyword to match', () => {
        assert.equal(run({ keywords: 'plain song' }).length, 5)
        assert.equal(run({ keywords: 'plain ogu' }).length, 0)
    })
    it('filters by difficulty and level range', () => {
        assert.deepEqual(titles(run({ difficulties: ['master'] })), ['Plain Song/11'])
        assert.deepEqual(titles(run({ levelFrom: 10, sort: 'levelHigh' })), ['[協] Shared/12?', 'Plain Song/11'])
    })
    it('sorts by level and by the romanized title', () => {
        assert.equal(run({ sort: 'levelHigh' })[0]?.chart.level, '12?')
        assert.equal(run({ sort: 'levelLow' })[0]?.chart.level, '*')
        assert.deepEqual([...new Set(run({ sort: 'title' }).map((e) => e.song.title))], ['Guess', 'おぐ', 'Plain Song', '[協] Shared'])
    })
    it('keeps charts without a number until the level range is narrowed', () => {
        assert.ok(titles(run({})).includes('(宴) Shared/*') || titles(run({})).some((t) => t.endsWith('/*')))
        assert.ok(!titles(run({ levelFrom: 2 })).some((t) => t.endsWith('/*')))
    })
    it('sorts by release date with newest first', () => assert.equal(run({ sort: 'release' })[0]?.song.title, 'おぐ'))
})

describe('search filters', () => {
    const set = (list: typeof entries) => new Set(titles(list))
    it('filters by the Easy difficulty', () => assert.deepEqual(titles(run({ difficulties: ['easy'] })), ['Plain Song/1']))
    it('takes several difficulties, utage kinds included', () => {
        assert.deepEqual(set(run({ difficulties: ['master', 'expert'] })), new Set(['Plain Song/11', 'Plain Song/8+']))
        assert.deepEqual(titles(run({ difficulties: ['【協】'] })), ['[協] Shared/12?'])
    })
    it('filters by level strings, ? levels included', () => {
        assert.deepEqual(set(run({ levels: ['12?', '11'] })), new Set(['[協] Shared/12?', 'Plain Song/11']))
    })
    it('filters by type, category and version', () => {
        assert.deepEqual(new Set(run({ types: ['dx'] }).map((e) => e.song.title)), new Set(['おぐ']))
        assert.equal(run({ types: ['utage'] }).length, 2)
        assert.equal(run({ categories: ['Test Category'] }).length, 7)
        assert.equal(run({ categories: ['Nothing'] }).length, 0)
        assert.deepEqual(new Set(run({ versions: ['Two+'] }).map((e) => e.song.title)), new Set(['おぐ', '[協] Shared']))
    })
    it('filters by artist and chart designer, by part of the name', () => {
        assert.equal(run({ artist: 'artist a' }).length, 5)
        assert.deepEqual(titles(run({ designer: 'master mak' })), ['Plain Song/11'])
    })
    it('filters by BPM range, hiding songs without a BPM once narrowed', () => {
        assert.equal(run({ bpmFrom: 100, bpmTo: 130 }).length, 5)
        assert.equal(run({ bpmFrom: 130 }).length, 0)
        assert.equal(run({}).length, 11)
    })
    it('filters by region, in or not in', () => {
        assert.equal(run({ region: 'intl' }).length, 4)
        assert.equal(run({ region: 'jp' }).length, 6)
        // Charts zetaraku has no regions for (Easy charts, songs it lacks) are not in a region.
        assert.equal(run({ region: '!intl' }).length, 7)
        assert.ok(!run({ region: 'jp' }).some((e) => e.chart.slot === 0))
    })
    it('shuffles the same way for one seed and differently for another', () => {
        assert.deepEqual(titles(run({ random: true }, 7)), titles(run({ random: true }, 7)))
        assert.notDeepEqual(titles(run({ random: true }, 7)), titles(run({ random: true }, 8)))
        assert.deepEqual(new Set(titles(run({ random: true }, 7))), set(run({})))
        assert.deepEqual(
            shuffle([1, 2, 3], 1).sort((a, b) => a - b),
            [1, 2, 3],
        )
    })
    it('orders levels as the game does', () =>
        assert.deepEqual(['13', '*', '12+', '12?', '12', '12+?', '7'].sort(compareLevels), ['7', '12', '12?', '12+', '12+?', '13', '*']))
})

describe('paginate', () => {
    it('counts pages and slices', () => {
        const page = paginate(entries, 2, 4)
        assert.equal(page.pageCount, 3)
        assert.equal(page.items.length, 3)
    })
})

describe('served songs', () => {
    const plain = catalog.songs.find((s) => s.title === 'Plain Song')!
    const [first, ...rest] = plain.charts
    const broken = (c: typeof first) => ({ ...c!, unbuildable: "Invalid slide '[8:1]'" })

    it('leaves out the charts the converter rejects', () => {
        const [song] = visibleSongs([{ ...plain, charts: [broken(first), ...rest] }])
        assert.deepEqual(song?.charts, rest)
        assert.ok(!toEntries([{ ...plain, charts: [broken(first), ...rest] }]).some((e) => e.chart.name === first?.name))
    })
    it('leaves out a song with no chart left, and keeps an untouched song as it is', () => {
        assert.deepEqual(visibleSongs([{ ...plain, charts: plain.charts.map(broken) }]), [])
        assert.equal(visibleSongs([plain])[0], plain)
    })
})

describe("an admin's level data", () => {
    const plain = catalog.songs.find((s) => s.title === 'Plain Song')!
    const official = { tap: 10, hold: 2, slide: 1, touch: 0, break: 1 }
    const chart = { ...plain.charts[0]!, officialNotes: official, notesDiff: { tap: -3 } }
    const song = { ...plain, charts: [chart] }
    const notesOf = (notes: typeof official) =>
        withLevelOverrides([song], new Map([[chart.name, { notesHash: 'x', notes }]]))[0]!.charts[0]!

    it("clears Drive's note-count difference when its counts are the official ones", () => {
        const served = notesOf(official)
        assert.equal(served.notesDiff, undefined)
        assert.deepEqual(served.notes, official)
    })
    it('gets its own difference when they are not', () => {
        assert.deepEqual(notesOf({ ...official, touch: 4, break: 0 }).notesDiff, { touch: 4, break: -1 })
    })
})
