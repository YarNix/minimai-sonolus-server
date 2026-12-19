import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { CHANGE_LISTS, levelChangesOf, levelNamesDiff } from '../src/admin/levelChanges.js'
import { type Catalog, difficultyLabel } from '../src/catalog/schema.js'
import { ingestSample } from './support.js'

const { catalog } = await ingestSample()
const plain = catalog.songs.find((s) => s.title === 'Plain Song')!
const easy = plain.charts.find((c) => c.slot === 0)!
const master = plain.charts.find((c) => c.slot === 4)!
const without = (c: Catalog, name: string): Catalog => {
    const next = structuredClone(c)
    for (const song of next.songs) song.charts = song.charts.filter((chart) => chart.name !== name)
    return next
}
const none = { newlyUnbuildable: [], fixed: [] }
const noBoards = { archived: [], reopened: [] }
const easyRef = { name: easy.name, title: plain.title, artist: plain.artist, difficulty: 'Easy', level: easy.level }

describe('a catalog run’s level lists', () => {
    it('lists added and removed levels by name, with title, artist, difficulty and level', () => {
        const before = without(catalog, easy.name)
        assert.deepEqual(levelNamesDiff(before, catalog), { added: [easy.name], removed: [] })
        assert.deepEqual(levelChangesOf(before, catalog, { ...levelNamesDiff(before, catalog), ...none }, noBoards), { added: [easyRef] })
        assert.deepEqual(levelChangesOf(catalog, before, { ...levelNamesDiff(catalog, before), ...none }, noBoards), { removed: [easyRef] })
    })
    it('takes newly unbuildable and fixed levels, and archived and reopened boards, from the next catalog', () => {
        const ref = { name: master.name, title: plain.title, artist: plain.artist, difficulty: 'Master', level: master.level }
        const changes = levelChangesOf(
            catalog,
            catalog,
            { added: [], removed: [], newlyUnbuildable: [master.name], fixed: [easy.name] },
            { archived: [master.name], reopened: [easy.name] },
        )
        assert.deepEqual(changes, { unbuildable: [ref], fixed: [easyRef], archived: [ref], reopened: [easyRef] })
    })
    it('labels an utage chart by its kind', () => {
        const song = catalog.songs.find((s) => s.type === 'utage')!
        const chart = song.charts[0]!
        const [ref] = levelChangesOf(
            catalog,
            catalog,
            { added: [], removed: [], ...none },
            { archived: [chart.name], reopened: [] },
        ).archived!
        assert.equal(ref!.difficulty, difficultyLabel(song, chart))
        assert.match(ref!.difficulty, /^【.+】$/)
    })
    it('leaves empty lists out, and a name neither catalog has', () => {
        assert.deepEqual(levelChangesOf(catalog, catalog, { ...levelNamesDiff(catalog, catalog), ...none }, noBoards), {})
        assert.deepEqual(levelChangesOf(catalog, catalog, { added: ['gone'], removed: ['gone'], ...none }, noBoards), {})
    })
    it('titles the lists in order: added, removed, unbuildable, fixed, archived, reopened', () =>
        assert.deepEqual(
            CHANGE_LISTS.map((l) => [l.list, l.title.en]),
            [
                ['added', 'New levels'],
                ['removed', 'Removed levels'],
                ['unbuildable', 'Newly unbuildable'],
                ['fixed', 'Fixed'],
                ['archived', 'Archived boards'],
                ['reopened', 'Reopened boards'],
            ],
        ))
})
