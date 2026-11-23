import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'

import { levelHash, simaiConverter } from '../src/converter/index.js'
import { buildLevelData } from '../src/converter/level.js'
import { type ArchetypeName } from '../src/converter/archetypes.js'
import { ARCHETYPES } from '../src/converter/archetypes.generated.js'
import { KIND_WEIGHTS, SCORE_RULES_VERSION, countNotes, kindOf, scoreRule, scoreTotals } from '../src/converter/notes.js'
import { createBuilders } from '../src/files/builders.js'
import { ingestSample } from './support.js'

describe('scoring rules from the engine (scoring.generated.ts)', () => {
    const names = Object.keys(ARCHETYPES) as ArchetypeName[]
    const scored = names.filter((name) => scoreRule(name).scored)

    it('classifies every archetype as scored or not', () => {
        for (const name of names) assert.equal(typeof scoreRule(name)?.scored, 'boolean', name)
        assert.equal(scored.length, 42)
    })
    it('gives every scored archetype a note kind whose weight is its engine weight', () => {
        for (const name of scored) {
            const rule = scoreRule(name)
            const kind = kindOf(name)
            assert.ok(kind, `${name} has no kind`)
            assert.equal(rule.scored && rule.weight, KIND_WEIGHTS[kind], `${name}: engine weight against ${kind}`)
        }
    })
    it('agrees with the archetype names on breaks and connecting slides', () => {
        for (const name of scored) assert.equal((scoreRule(name) as { break: boolean }).break, name.includes('Break'), name)
        assert.deepEqual(
            names.filter((name) => name.endsWith('Note') && !scoreRule(name).scored),
            ['ConnSlideNote', 'ConnWifiSlideNote'],
        )
    })
    it('names the rules by a hash', () => assert.match(SCORE_RULES_VERSION, /^[0-9a-f]{12}$/))
})

describe('score totals', () => {
    it('weighs notes as the engine does', () =>
        assert.deepEqual(scoreTotals({ tap: 4, hold: 3, slide: 2, touch: 1, break: 2 }), {
            base: 500 * 5 + 1000 * 3 + 1500 * 2 + 2500 * 2,
            bonus: 200,
            dx: 3 * 12,
        }))
    it('counts a break hold or break slide as a break, once (a break slide keeps its own star tap)', () => {
        const notes = countNotes(buildLevelData('&inote_5=(120){4}1bh[4:1],2-6b[4:1],3b,E', 5).entities)
        assert.deepEqual(notes, { tap: 1, hold: 0, slide: 0, touch: 0, break: 3 })
        assert.deepEqual(scoreTotals(notes), { base: 8000, bonus: 300, dx: 12 })
    })
    it('gives a chart without notes nothing', () => assert.deepEqual(scoreTotals({ tap: 0, hold: 0, slide: 0, touch: 0, break: 0 }), { base: 0, bonus: 0, dx: 0 }))
})

describe('content hash', async () => {
    const { catalog, sources } = await ingestSample()
    const charts = catalog.songs.flatMap((song) => song.charts.map((chart) => ({ song, chart })))

    it('is the SHA-1 of the level data the server serves', async () => {
        const builders = createBuilders(sources, simaiConverter)
        for (const { song, chart } of charts.filter((c) => c.chart.contentHash)) {
            const served = gunzipSync((await builders.data({ kind: 'level_data', key: 'k', song, chart })).body)
            assert.equal(chart.contentHash, createHash('sha1').update(served).digest('hex'), `${song.title} ${chart.inote}`)
        }
    })
    it('is set on every chart the converter builds, alongside its note counts and notes hash', () => {
        for (const { chart } of charts) {
            assert.equal(chart.contentHash !== undefined, chart.notes !== undefined)
            assert.equal(chart.notesHash !== undefined, chart.notes !== undefined)
        }
        assert.ok(charts.some((c) => c.chart.contentHash))
    })
    it('stays the same on a second ingest', async () => {
        const again = await ingestSample(new Date('2026-12-01T00:00:00Z'))
        assert.deepEqual(
            again.catalog.songs.flatMap((s) => s.charts.map((c) => c.contentHash)),
            charts.map((c) => c.chart.contentHash),
        )
    })
    it('changes with what is played: notes, timing and count-in', () => {
        const hash = (text: string, bpm?: number) => levelHash(buildLevelData(text, 5, bpm))
        const base = hash('&inote_5=(120){4}1,2,E')
        assert.notEqual(hash('&inote_5=(120){4}1,3,E'), base)
        assert.notEqual(hash('&inote_5=(121){4}1,2,E'), base)
        assert.notEqual(hash('&inote_5=(120){4}1,2,E', 150), base)
        assert.equal(hash('&title=Renamed\n&inote_5=(120){4}1,2,E'), base, 'not with metadata')
    })
})
