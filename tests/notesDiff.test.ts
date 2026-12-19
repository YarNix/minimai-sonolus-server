import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { indexZetaraku, type ZetarakuData } from '../src/catalog/zetaraku.js'
import { notesDiffOf, officialNotes } from '../src/catalog/officialNotes.js'
import { SourceCache } from '../src/files/sources.js'
import { ingestSongs } from '../src/ingest/ingest.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { fixtureDrive, readJson, sampleRows } from './support.js'

const counts = (tap: number, hold: number, touch: number | null = null) => ({
    tap,
    hold,
    slide: 0,
    touch,
    break: 0,
    total: tap + hold + (touch ?? 0),
})

describe('note counts against zetaraku', () => {
    const ours = { tap: 4, hold: 1, slide: 0, touch: 0, break: 2 }

    it('gives only the types that differ, ours less theirs', () =>
        assert.deepEqual(notesDiffOf(ours, { tap: 5, hold: 1, slide: 0, touch: 0, break: 1, total: 7 }), { tap: -1, break: 1 }))
    it('gives nothing when they match', () =>
        assert.equal(notesDiffOf(ours, { tap: 4, hold: 1, slide: 0, touch: 0, break: 2, total: 7 }), undefined))
    it("counts an STD sheet's null touch as none", () => {
        assert.deepEqual(officialNotes({ tap: 4, hold: 1, slide: 0, touch: null, break: 2, total: 7 }), ours)
        assert.equal(notesDiffOf(ours, { tap: 4, hold: 1, slide: 0, touch: null, break: 2, total: 7 }), undefined)
    })
    it('has no official counts without a total (utage)', () => {
        const none = { tap: null, hold: null, slide: null, touch: null, break: null, total: null }
        assert.equal(officialNotes(none), undefined)
        assert.equal(notesDiffOf(ours, none), undefined)
        assert.equal(notesDiffOf(ours, undefined), undefined)
    })
})

describe('ingest compares note counts with zetaraku', async () => {
    const data = await readJson<ZetarakuData>('zetaraku.sample.json')
    const plain = data.songs.find((s) => s.title === 'Plain Song')!
    // Plain Song as served: Basic 4 taps; Advanced 5 taps and a break; Expert taps, a hold and a slide; Master a tap,
    // a hold and 2 touches. zetaraku: Basic exact, Advanced and Master off, Expert without counts.
    plain.sheets[0]!.noteCounts = counts(4, 0)
    plain.sheets[1]!.noteCounts = counts(3, 0)
    plain.sheets[3]!.noteCounts = counts(0, 2)
    const drive = fixtureDrive()
    const { catalog, notesCheck } = await ingestSongs(await sampleRows(), undefined, {
        drive,
        sources: new SourceCache(new MemoryStore(), drive),
        zetaraku: indexZetaraku(data),
    })
    const charts = catalog.songs.find((s) => s.title === 'Plain Song')!.charts

    it('records the difference on the chart only when there is one', () =>
        assert.deepEqual(
            charts.map((c) => c.notesDiff),
            [undefined, undefined, { tap: 2, break: 1 }, undefined, { tap: 1, hold: -1, touch: 2 }],
        ))
    it('sums up exact, differing, unofficial and unbuildable charts', () => {
        assert.deepEqual(notesCheck, { exact: 1, differs: 2, noOfficial: 8, unbuildable: 0 })
        assert.equal(
            Object.values(notesCheck).reduce((a, b) => a + b),
            catalog.songs.flatMap((s) => s.charts).length,
        )
    })
})
