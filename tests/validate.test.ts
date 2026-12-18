import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'

import type { ReplayConfiguration, ReplayData } from '@sonolus/core'

import { buildLevelData, countBreakSlides, countNotes, REPLAY_LAYOUT } from 'sonolus-minimai-engine'
import { ReplayError, readReplay } from '../src/scoring/replay.js'
import { validatePlay } from '../src/scoring/validate.js'
import { J, engineReplay, replayOptions, scoredIndexes } from './replays.js'
import { FIXTURES } from './support.js'

/** Achievement as the engine computes and floors it (scoring.py, counter.py), written out independently. */
const achievementOf = (base: number, totalBase: number, bonus: number, totalBonus: number) =>
    Math.floor(((base / totalBase) * 100 + bonus / totalBonus) * 10_000 + 1e-3)

// Taps (4 break), holds (1 break), 6 slides (2 break: one plain, one Wi-Fi; each slide's star is a tap of its own), 4 touches.
const CHART = [
    '&inote_5=(120){8}',
    '1,2,3,4,5,6,7,8,1b,2b,3,4,5,6,7,8,1,2,3,4,5,6,7,8,1,2,3,4,5,6,7,8,1,2,3,4,5b,6b,7,8,',
    '1h[4:1],2h[4:1],3h[4:1],4h[4:1],5h[4:1],6h[4:1],7h[4:1],8bh[4:1],',
    '{4}1-5[4:1],2-6[4:1],3-7[4:1],4-8[4:1],5-1b[4:1],6w2b[4:1],',
    'B1,B2,B3,B4,,,,,E',
].join('')
const level = buildLevelData(CHART, 5)
const scored = scoredIndexes(level.entities)
const options = replayOptions
const replayOf = (judge: (n: number) => number, life = 0) => engineReplay(level.entities, judge, life)

const all = (name: string) => () => J[name]!
const check = (replay: ReplayData, configuration = options()) => validatePlay(level.entities, readReplay(replay, configuration))
const ok = (v: ReturnType<typeof check>) => {
    assert.ok(v.ok, v.ok ? '' : `${v.reason}: ${v.detail}`)
    return v
}
const reasonOf = (v: ReturnType<typeof check>) => (v.ok ? 'ok' : v.reason)

describe('the test chart', () =>
    it('has every kind of note, breaks and two break slides', () => {
        assert.deepEqual(countNotes(level.entities), { tap: 42, hold: 7, slide: 4, touch: 4, break: 7 })
        assert.equal(countBreakSlides(level.entities), 2)
        assert.equal(scored.length, 64)
    }))

describe('validatePlay: finishing the score', () => {
    it('gives 101.0000%, full DX and AP+ for all critical perfect', () => {
        const v = ok(check(replayOf(all('CRITICAL_PERFECT'))))
        assert.deepEqual([v.achievementUnits, v.achievement, v.dxScore, v.maxCombo, v.grade], [1_010_000, 101, 3 * 64, 64, 'AP_PLUS'])
        assert.equal(v.judgments.CRITICAL_PERFECT, 64)
    })
    it('gives 0 for all miss', () => {
        const v = ok(check(replayOf(all('MISS'))))
        assert.deepEqual([v.achievementUnits, v.dxScore, v.maxCombo, v.grade], [0, 0, 0, 'NONE'])
    })
    it('grades a high perfect on a break AP, on a tap still AP+', () => {
        const breakIndex = scored.findIndex((i) => level.entities[i]!.archetype.includes('Break'))
        assert.equal(ok(check(replayOf((n) => (n === breakIndex ? J.HIGH_PERFECT! : J.CRITICAL_PERFECT!)))).grade, 'AP')
        assert.equal(ok(check(replayOf((n) => (n === 0 ? J.HIGH_PERFECT! : J.CRITICAL_PERFECT!)))).grade, 'AP_PLUS')
    })
    it('floors to four decimals as the engine shows it', () => {
        // One great on a tap: base 42 × 500 + 7 × 1,000 + 4 × 1,500 + 4 × 500 + 7 × 2,500 = 53,500, less 100.
        assert.equal(
            ok(check(replayOf((n) => (n === 0 ? J.CRITICAL_GREAT! : J.CRITICAL_PERFECT!)))).achievementUnits,
            achievementOf(53_400, 53_500, 700, 700),
        )
    })
    it('accepts a failed play', () => assert.ok(ok(check(replayOf(all('GOOD')))).achievement < 80))
    it('takes the max combo from the stream, not the final one', () => {
        const v = ok(check(replayOf((n) => (n === 40 ? J.MISS! : J.CRITICAL_PERFECT!))))
        assert.equal(v.maxCombo, 40)
    })
})

describe('validatePlay: options', () => {
    const perfect = replayOf(all('CRITICAL_PERFECT'))

    it('rejects Strict Slide Judgment on a chart with break slides, and accepts it without', () => {
        assert.equal(reasonOf(check(perfect, options({ strict: 1 }))), 'strict-slide-with-break-slides')
        const plain = buildLevelData('&inote_5=(120){4}1-5[4:1],2-6[4:1],3b,E', 5)
        const plainPlay = {
            entities: plain.entities.map((_, i) => ({ data: i ? [] : [{ name: 'replayVersion', value: 1 }] })),
            streams: [],
        } as unknown as ReplayData
        const v = validatePlay(plain.entities, readReplay(plainPlay, options({ strict: 1 })))
        assert.notEqual(reasonOf(v), 'strict-slide-with-break-slides')
    })
    it('counts the notes a Life Challenge dropped as missed', () => {
        const dropped = (n: number) => (n < 20 ? J.CRITICAL_PERFECT! : 0)
        const v = ok(check(replayOf(dropped, 0), options({ life: 10 })))
        assert.deepEqual([v.endedByChallenge, v.judgments.unscored, v.grade], [true, 44, 'NONE'])
        const asMisses = ok(check(replayOf((n) => (n < 20 ? J.CRITICAL_PERFECT! : J.MISS!))))
        assert.deepEqual([v.achievementUnits, v.dxScore], [asMisses.achievementUnits, asMisses.dxScore])
    })
    it('counts a note that exports no judgment as never judged, as real replays of a challenge that ran out show', () => {
        const r = replayOf((n) => (n < 20 ? J.CRITICAL_PERFECT! : 0), 0)
        for (const e of r.entities) e.data = e.data.filter((d) => !(d.name === 'arcadeJudgment' && d.value === 0))
        assert.equal(ok(check(r, options({ life: 10 }))).judgments.unscored, 44)
        assert.equal(reasonOf(check(r)), 'unscored-note', 'and as a quit play without the challenge')
    })
    it('rejects unjudged notes otherwise', () => {
        const dropped = (n: number) => (n < 20 ? J.CRITICAL_PERFECT! : 0)
        assert.equal(reasonOf(check(replayOf(dropped, 3), options({ life: 10 }))), 'unscored-note', 'lives left')
        assert.equal(reasonOf(check(replayOf(dropped, 0), options({ life: 10, end: 0 }))), 'unscored-note', 'without End at 0 Life')
        assert.equal(reasonOf(check(replayOf(dropped, 0))), 'unscored-note', 'without the challenge')
    })
    it('rejects a level speed other than 100%', () => {
        for (const speed of [0.5, 0.9, 1.1, 2]) assert.equal(reasonOf(check(perfect, options({ speed }))), 'level-speed', `${speed}`)
        ok(check(perfect, options({ speed: 1 })))
    })
    it('needs the options it reads', () => {
        assert.throws(() => readReplay(perfect, { options: [1], optionNames: ['#SPEED'] }), ReplayError)
        const { options: values, optionNames } = options()
        assert.throws(
            () => readReplay(perfect, { options: values.slice(1), optionNames: optionNames!.slice(1) }),
            ReplayError,
            'without #SPEED',
        )
    })
})

describe('validatePlay: tampering', () => {
    const perfect = () => replayOf(all('CRITICAL_PERFECT'))
    const stream = (replay: ReplayData, name: keyof typeof REPLAY_LAYOUT.scoreStreams) =>
        replay.streams!.find((s) => s.id === REPLAY_LAYOUT.scoreStreams[name])!

    it('catches a stream that does not match the judgments', () => {
        const r = replayOf(all('GOOD'))
        stream(r, 'baseEarned').values.push(5000)
        assert.equal(reasonOf(check(r)), 'stream-mismatch')
    })
    it('catches judgments raised without the stream', () => {
        const r = replayOf(all('GOOD'))
        for (const e of r.entities) for (const d of e.data) if (d.name === 'arcadeJudgment') d.value = J.CRITICAL_PERFECT!
        assert.equal(reasonOf(check(r)), 'stream-mismatch')
    })
    it('catches a stream that goes down', () => {
        const r = perfect()
        stream(r, 'dxEarned').values.push(-3, 3)
        assert.equal(reasonOf(check(r)), 'stream-decreasing')
    })
    it('catches a combo above the notes hit', () => {
        const r = perfect()
        stream(r, 'combo').values.push(5, -5)
        assert.equal(reasonOf(check(r)), 'combo-above-notes')
    })
    it('catches a judgment the engine has not', () => {
        const r = perfect()
        r.entities[scored[0]!]!.data[0]!.value = 12
        assert.equal(reasonOf(check(r)), 'bad-judgment')
    })
    it('catches a replay for another level or version', () => {
        assert.equal(reasonOf(validatePlay(level.entities.slice(1), readReplay(perfect(), options()))), 'entity-count')
        const r = perfect()
        r.entities[0]!.data[0]!.value = 2
        assert.equal(reasonOf(check(r)), 'replay-version')
    })
})

// A real play, recorded on 2026-11-16 (fixtures/replays is out of git: it holds a real chart). It is the only check of
// the replay stream format against what the engine actually writes: every other replay here is made by
// tests/replays.ts from the same engine constants the validator reads. CI has no fixtures/replays, so CI always skips it.
const replays = join(FIXTURES, 'replays')
const gz = (name: string) => readFile(join(replays, name)).then((b) => JSON.parse(gunzipSync(b).toString('utf8')) as unknown)
const real = await Promise.all(['ymtwtm-master.level.gz', 'ymtwtm-master.replay.gz', 'ymtwtm-master.configuration.gz'].map(gz)).catch(
    () => undefined,
)

describe('a real replay', { skip: real ? undefined : 'no fixtures/replays (always skipped in CI)' }, () => {
    it('validates, its stream agreeing with its judgments, and finishes as the engine showed it', () => {
        const [lvl, data, configuration] = real as [{ entities: { archetype: string }[] }, ReplayData, ReplayConfiguration]
        const v = ok(validatePlay(lvl.entities, readReplay(data, configuration)))
        assert.equal(v.achievementUnits, achievementOf(439_450, 455_000, 875, 1_000))
        assert.deepEqual([v.dxScore, v.maxCombo, v.grade, v.endedByChallenge], [1645, 206, 'NONE', false])
        assert.deepEqual(v.judgments, {
            CRITICAL_PERFECT: 374,
            HIGH_PERFECT: 152,
            LOW_PERFECT: 78,
            CRITICAL_GREAT: 40,
            HIGH_GREAT: 17,
            LOW_GREAT: 6,
            GOOD: 7,
            MISS: 10,
            unscored: 0,
        })
        // By kind: as many notes of each kind as the chart has, adding up to the totals.
        const kinds = Object.values(v.byKind)
        for (const [name, total] of Object.entries(v.judgments))
            assert.equal(
                kinds.reduce((n, k) => n + k[name as keyof typeof v.judgments], 0),
                total,
                name,
            )
        const sum = (k: keyof typeof v.byKind) => Object.values(v.byKind[k]).reduce((n, c) => n + c, 0)
        assert.deepEqual(
            Object.fromEntries(Object.keys(v.byKind).map((k) => [k, sum(k as keyof typeof v.byKind)])),
            countNotes(lvl.entities),
        )
        // Sonolus's own result counts differently (combo 89, four judgments): not used.
        assert.equal(data.result.combo, 89)
    })
})
