import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { describe, it } from 'node:test'

import { countNotes } from '../src/converter/notes.js'
import { type LevelEntities, type LevelEntity, isScoredArchetype, notesHash } from '../src/converter/notesHash.js'

// Two of the engine's test levels (minimai commit 9d30999), level data as the engine builds it.
const DIR = join(import.meta.dirname, '../fixtures/engine-levels')
type Level = LevelEntities & { bgmOffset?: number }
const load = (name: string): Level => JSON.parse(gunzipSync(readFileSync(join(DIR, `${name}.json.gz`))).toString('utf8')) as Level
const names = readdirSync(DIR).map((f) => f.replace('.json.gz', ''))

const clone = (level: Level) => structuredClone(level)
const field = (e: LevelEntity, name: string) => e.data?.find((d) => d.name === name)
const set = (e: LevelEntity, name: string, value: number) => {
    const f = field(e, name)
    assert.ok(f, `${e.archetype} has no ${name}`)
    f.value = value
}
const first = (level: Level, archetype: string | RegExp) => {
    const hit = level.entities.find((e) => (typeof archetype === 'string' ? e.archetype === archetype : archetype.test(e.archetype)))
    assert.ok(hit, `no ${String(archetype)}`)
    return hit
}

// Names the engine flags as scored and not scored (every named play archetype, checked by introspection of the
// engine at commit 9d30999). The generated rules must agree; abstract bases are not in them and count as unscored.
const ENGINE_SCORED = ['BreakDoubleStarNote', 'BreakHoldNote', 'BreakSlideNote', 'BreakStarNote', 'BreakTapNote', 'BreakTouchHoldNote', 'BreakTouchNote', 'BreakWifiSlideNote', 'DoubleStarNote', 'EachDoubleStarNote', 'EachHoldNote', 'EachSlideNote', 'EachStarNote', 'EachTapNote', 'EachTouchHoldNote', 'EachTouchNote', 'EachWifiSlideNote', 'ExBreakDoubleStarNote', 'ExBreakHoldNote', 'ExBreakStarNote', 'ExBreakTapNote', 'ExBreakTouchHoldNote', 'ExBreakTouchNote', 'ExDoubleStarNote', 'ExEachDoubleStarNote', 'ExEachHoldNote', 'ExEachStarNote', 'ExEachTapNote', 'ExEachTouchHoldNote', 'ExEachTouchNote', 'ExHoldNote', 'ExStarNote', 'ExTapNote', 'ExTouchHoldNote', 'ExTouchNote', 'NormalHoldNote', 'NormalSlideNote', 'NormalStarNote', 'NormalTapNote', 'NormalTouchHoldNote', 'NormalTouchNote', 'NormalWifiSlideNote']
const ENGINE_UNSCORED = ['BaseHold', 'BaseNote', 'BaseSingleSlide', 'BaseSlide', 'BaseTouch', 'BaseTouchHold', 'BaseWifiSlide', 'ButtonBaseInput', 'ConnSlideNote', 'ConnWifiSlideNote', 'Initialization', 'Ring', 'TouchBaseInput', '_ActivityManager', '_CenterCounter', '_InputManager']

describe('isScoredArchetype', () => {
    it('agrees with the engine for every named play archetype', () => {
        for (const n of ENGINE_SCORED) assert.equal(isScoredArchetype(n), true, n)
        for (const n of ENGINE_UNSCORED) assert.equal(isScoredArchetype(n), false, n)
    })
})

describe('notesHash on the engine test levels', () => {
    it('is a 40 character hex string, the same on every call, and different for every level', () => {
        const hashes = names.map((n) => notesHash(load(n)))
        for (const h of hashes) assert.match(h, /^[0-9a-f]{40}$/)
        assert.deepEqual(hashes, names.map((n) => notesHash(load(n))))
        assert.equal(new Set(hashes).size, names.length)
    })
})

describe('all the miscellaneous changes at once, on every test level', () => {
    it('leave the hash alone, and the counts with it', () => {
        for (const name of names) {
            const original = load(name)
            const level = clone(original)
            level.bgmOffset = 9
            level.entities = level.entities.filter((e) => e.archetype !== 'EachLine')
            for (const e of level.entities) {
                if (e.archetype === 'Initialization') set(e, 'countInBpm', 77)
                for (const d of e.data ?? []) if (d.name === 'speed' || d.name === 'rotateSpeed') d.value = 5
            }
            const rename = new Map(level.entities.map((e, i) => [e.name, `n${i}`] as const))
            for (const e of level.entities) {
                e.name = rename.get(e.name) as string
                for (const d of e.data ?? []) if (d.ref !== undefined && rename.has(d.ref)) d.ref = rename.get(d.ref) as string
            }
            level.entities.reverse()
            assert.equal(notesHash(level), notesHash(original), name)
            // A board is (level, notes hash, rules), so the counts must follow from the hash under the same rules.
            assert.deepEqual(countNotes(level.entities), countNotes(original.entities), name)
        }
    })
})

describe('changes that must not move the hash', () => {
    const base = load('test-simai')
    const expected = notesHash(base)

    it('the count-in', () => {
        const level = clone(base)
        set(first(level, 'Initialization'), 'countInBpm', 150)
        assert.equal(notesHash(level), expected)
    })
    it('the Initialization entity itself', () => {
        const level = clone(base)
        level.entities = level.entities.filter((e) => e.archetype !== 'Initialization')
        assert.equal(notesHash(level), expected)
    })
    it('the audio offset', () => {
        const level = clone(base)
        level.bgmOffset = (level.bgmOffset ?? 0) + 1.5
        assert.equal(notesHash(level), expected)
    })
    it('cosmetic fields: speed, fireworks, star rotation', () => {
        const level = clone(base)
        let changed = 0
        for (const e of level.entities) {
            for (const d of e.data ?? []) {
                if (d.name === 'speed') d.value = 2
                else if (d.name === 'firework') d.value = 1
                else if (d.name === 'hasCustomRotation') d.value = 1
                else if (d.name === 'rotateSpeed') d.value = 3
                else continue
                changed++
            }
        }
        assert.ok(changed > 100, `only ${changed} fields changed`)
        assert.equal(notesHash(level), expected)
    })
    it('each-lines', () => {
        const level = clone(base)
        const before = level.entities.length
        level.entities = level.entities.filter((e) => e.archetype !== 'EachLine')
        assert.ok(level.entities.length < before)
        assert.equal(notesHash(level), expected)
    })
    it('entity names and order', () => {
        const level = clone(base)
        const rename = new Map(level.entities.map((e, i) => [e.name, `e${level.entities.length - i}`] as const))
        for (const e of level.entities) {
            e.name = rename.get(e.name) as string
            for (const d of e.data ?? []) if (d.ref !== undefined) d.ref = rename.get(d.ref) as string
        }
        level.entities.reverse()
        assert.equal(notesHash(level), expected)
    })
    it('floating point noise in the beats', () => {
        const level = clone(base)
        for (const e of level.entities) for (const d of e.data ?? []) if (d.name === '#BEAT' && d.value !== undefined) d.value += 1e-9
        assert.equal(notesHash(level), expected)
    })
    it('a tempo change after the last note', () => {
        const level = clone(base)
        level.entities.push({ archetype: '#BPM_CHANGE', data: [{ name: '#BEAT', value: 100000 }, { name: '#BPM', value: 333 }] })
        assert.equal(notesHash(level), expected)
    })
    it('a tempo change that repeats the current tempo', () => {
        const level = clone(base)
        const [a, b] = level.entities.filter((e) => e.archetype === '#BPM_CHANGE')
        assert.ok(a && b)
        const beat = (numberOf(a, '#BEAT') + numberOf(b, '#BEAT')) / 2
        level.entities.push({ archetype: '#BPM_CHANGE', data: [{ name: '#BEAT', value: beat }, { name: '#BPM', value: numberOf(a, '#BPM') }] })
        assert.equal(notesHash(level), expected)
    })
})

const numberOf = (e: LevelEntity, name: string) => field(e, name)?.value ?? 0

describe('changes that must move the hash', () => {
    const base = load('test-simai')
    const expected = notesHash(base)
    const moved = (change: (level: Level) => void, from: Level = base) => {
        const level = clone(from)
        change(level)
        return notesHash(level)
    }

    it('a note moves', () => assert.notEqual(moved((l) => set(first(l, 'NormalTapNote'), '#BEAT', numberOf(first(l, 'NormalTapNote'), '#BEAT') + 0.25)), expected))
    it('a note changes button', () => assert.notEqual(moved((l) => set(first(l, 'NormalTapNote'), 'button', 8)), expected))
    it('a note changes kind, so a change of counts always changes the hash', () =>
        assert.notEqual(moved((l) => (first(l, 'NormalTapNote').archetype = 'BreakTapNote')), expected))
    it('a note is added', () =>
        assert.notEqual(moved((l) => l.entities.push({ ...structuredClone(first(l, 'NormalTapNote')), name: 'extra', })), expected))
    it('a note is removed', () => assert.notEqual(moved((l) => l.entities.splice(l.entities.indexOf(first(l, 'NormalTapNote')), 1)), expected))
    it('a hold changes length', () => {
        const holds = load('test-hold')
        assert.notEqual(moved((l) => set(first(l, 'NormalHoldNote'), 'holdDuration', 9), holds), notesHash(holds))
    })
    it('a slide changes its final length', () => assert.notEqual(moved((l) => set(first(l, 'NormalSlideNote'), 'slideDuration', 7)), expected))
    it('a slide changes shape in a middle segment', () => assert.notEqual(moved((l) => set(first(l, 'ConnSlideNote'), 'track', numberOf(first(l, 'ConnSlideNote'), 'track') + 1)), expected))
    it('a slide is mirrored', () => assert.notEqual(moved((l) => set(first(l, 'NormalSlideNote'), 'isMirrored', 1)), expected))
    it('a touch moves to another sensor', () => assert.notEqual(moved((l) => set(first(l, 'NormalTouchNote'), 'sensor', 7)), expected))
    it('the tempo changes before the notes', () => {
        assert.notEqual(moved((l) => set(first(l, '#BPM_CHANGE'), '#BPM', numberOf(first(l, '#BPM_CHANGE'), '#BPM') + 1)), expected)
    })
    it('a note is doubled at the same time', () => {
        const tap = structuredClone(first(base, 'NormalTapNote'))
        assert.notEqual(moved((l) => l.entities.push({ ...tap, name: 'twin' })), expected)
    })
})
