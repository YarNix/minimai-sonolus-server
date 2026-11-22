import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'

import { levelHash, simaiConverter } from '../src/converter/index.js'
import { ARCHETYPES } from '../src/converter/archetypes.generated.js'
import { makeEntity } from '../src/converter/archetypes.js'
import { buildLevelData, buildableArchetypes } from '../src/converter/level.js'
import { countNotes, scoreTotals, scoredNotes } from '../src/converter/notes.js'
import { COSMETIC_FIELDS, notesHash } from '../src/converter/notesHash.js'

const FIXTURES = join(import.meta.dirname, '../fixtures')

/** `<golden>.counts.json`, written by tools/golden_levels.py from the engine's own classes. */
type EngineCounts = { byWeight: Record<string, number>; breaks: number; scoredNotes: number; totals: { base: number; bonus: number; dx: number } }

// Goldens are not in git: `MINIMAI_DIR=<your minimai checkout> npm run engine:goldens` builds them from
// fixtures/maidata.txt (a chart with every archetype) and any other maidata you put in fixtures/levels.
const DIR = join(FIXTURES, 'levels')
const files = await readdir(DIR).catch(() => [] as string[])
const goldens = files
    .map((f) => /^(.+)\.(\d+)\.(json\.gz|error\.txt)$/.exec(f))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ stem: m[1]!, chart: Number(m[2]), file: m[0], error: m[3] === 'error.txt' }))

const noGoldens = goldens.length === 0 ? 'no goldens: run MINIMAI_DIR=<your minimai checkout> npm run engine:goldens' : undefined

describe('buildLevelData against the engine tool (tools/golden_levels.py)', { skip: noGoldens }, () => {
    it('covers every archetype with fixtures/maidata.txt', async () => {
        const built = new Set<string>()
        for (const golden of goldens.filter((g) => g.stem === 'maidata' && !g.error)) {
            const level = JSON.parse(gunzipSync(await readFile(join(DIR, golden.file))).toString('utf8')) as ReturnType<typeof buildLevelData>
            for (const entity of level.entities) built.add(entity.archetype)
        }
        assert.deepEqual([...buildableArchetypes()].filter((name) => !built.has(name)), [])
    })

    for (const golden of goldens) {
        it(`${golden.stem} &inote_${golden.chart}`, async () => {
            const text = await readFile(join(DIR, `${golden.stem}.txt`), 'utf8')
            if (golden.error) {
                const expected = (await readFile(join(DIR, golden.file), 'utf8')).trim().replace(/^\w+: /, '')
                assert.throws(() => buildLevelData(text, golden.chart), (error: Error) => error.message === expected)
                return
            }
            const expected = JSON.parse(gunzipSync(await readFile(join(DIR, golden.file))).toString('utf8')) as ReturnType<typeof buildLevelData>
            const actual = buildLevelData(text, golden.chart)
            assert.equal(actual.bgmOffset, expected.bgmOffset)
            assert.equal(actual.entities.length, expected.entities.length, 'entity count')
            expected.entities.forEach((entity, i) => assert.deepEqual(actual.entities[i], entity, `entity ${i}`))
        })
    }

    it('keeps every golden on its board version through changes that are not notes; contentHash moves with the count-in', async () => {
        for (const golden of goldens.filter((g) => !g.error)) {
            const level = buildLevelData(await readFile(join(DIR, `${golden.stem}.txt`), 'utf8'), golden.chart)
            const changed = structuredClone(level)
            changed.bgmOffset += 1.5
            changed.entities = changed.entities.filter((e) => e.archetype !== 'EachLine')
            for (const e of changed.entities) {
                for (const d of e.data) {
                    if ('value' in d && d.name === 'countInBpm') d.value += 77
                    if ('value' in d && COSMETIC_FIELDS.has(d.name)) d.value += 1
                }
            }
            const rename = new Map(changed.entities.map((e, i) => [e.name, `r${i}`] as const))
            for (const e of changed.entities) {
                e.name = rename.get(e.name)!
                for (const d of e.data) if ('ref' in d) d.ref = rename.get(d.ref) ?? d.ref
            }
            changed.entities.reverse()
            const label = `${golden.stem} &inote_${golden.chart}`
            assert.equal(notesHash(changed), notesHash(level), label)
            assert.notEqual(levelHash(changed), levelHash(level), label)
        }
    })

    for (const golden of goldens.filter((g) => !g.error)) {
        it(`counts ${golden.stem} &inote_${golden.chart} as the engine does`, async () => {
            const expected = JSON.parse(await readFile(join(DIR, `${golden.stem}.${golden.chart}.counts.json`), 'utf8')) as EngineCounts
            const notes = countNotes(buildLevelData(await readFile(join(DIR, `${golden.stem}.txt`), 'utf8'), golden.chart).entities)
            const byWeight = { 1: notes.tap + notes.touch, 2: notes.hold, 3: notes.slide }
            assert.deepEqual(
                Object.entries(byWeight).filter(([, n]) => n > 0),
                Object.entries(expected.byWeight),
                'non-break notes by weight',
            )
            assert.equal(notes.break, expected.breaks, 'breaks')
            assert.equal(scoredNotes(notes), expected.scoredNotes)
            assert.deepEqual(scoreTotals(notes), expected.totals)
        })
    }
})

describe('simaiConverter', () => {
    it('gzips the level data', async () => {
        const text = await readFile(join(FIXTURES, 'maidata.txt'), 'utf8')
        const body = await simaiConverter(text, 5)
        assert.deepEqual(JSON.parse(gunzipSync(body).toString('utf8')), buildLevelData(text, 5))
    })
    it('rejects a chart the maidata does not have', async () =>
        assert.rejects(simaiConverter('&inote_2=1,', 3), /maidata has no inote_3/))
})

describe('count-in BPM', () => {
    const countIn = (level: ReturnType<typeof buildLevelData>) =>
        level.entities.find((e) => e.archetype === 'Initialization')?.data.flatMap((d) => (d.name === 'countInBpm' && 'value' in d ? [d.value] : []))[0]
    const chart = '(150){4}1,2,3,E'

    it("uses the song's BPM (zetaraku's) over &wholebpm", () => assert.equal(countIn(buildLevelData(`&wholebpm=180\n&inote_5=${chart}`, 5, 200)), 200))
    it('uses &wholebpm without one', () => assert.equal(countIn(buildLevelData(`&wholebpm=180\n&inote_5=${chart}`, 5)), 180))
    it("uses the song's BPM without &wholebpm", () => assert.equal(countIn(buildLevelData(`&inote_5=${chart}`, 5, 200)), 200))
    it('leaves the count-in out as the engine tool does with neither', () => assert.equal(countIn(buildLevelData(`&inote_5=${chart}`, 5)), 0))
    it('passes the BPM through simaiConverter', async () => {
        const level = JSON.parse(gunzipSync(await simaiConverter(`&inote_5=${chart}`, 5, 200)).toString('utf8')) as ReturnType<typeof buildLevelData>
        assert.equal(countIn(level), 200)
    })
})

describe('archetypes from the engine (tools/archetypes.py)', () => {
    it('has every archetype the builder can name', () => {
        const names = buildableArchetypes()
        for (const name of names) assert.ok(name in ARCHETYPES, name)
        assert.ok(names.size > 40)
    })
    it('lists every field in the engine order, with the engine defaults', () => {
        const note = makeEntity('NormalTapNote', { '#BEAT': 2 })
        assert.deepEqual(Object.keys(note.fields), Object.keys(ARCHETYPES.NormalTapNote))
        assert.deepEqual(note.fields, { button: 1, firework: 0, '#BEAT': 2, speed: 1, hasCustomRotation: 0, rotateSpeed: 0 })
        assert.equal(makeEntity('EachLine', {}).fields.left, null)
    })
    it('rejects a field the engine does not have', () =>
        assert.throws(() => makeEntity('NormalTapNote', { '#BEAT': 0, sensor: 3 } as never), /NormalTapNote has no field 'sensor'/))
})

describe('simai forms read with a part ignored (minimai 00bb5d2)', () => {
    const build = (chart: string) => {
        const warnings: string[] = []
        const level = buildLevelData(`&inote_5=${chart}`, 5, undefined, warnings)
        return { level, warnings }
    }
    const archetypes = (chart: string) => build(chart).level.entities.map((e) => e.archetype)
    it('reads C8 as the center touch, with a warning', () => {
        const { warnings } = build('C8,E')
        assert.deepEqual(archetypes('C8,E'), archetypes('C,E'))
        assert.deepEqual(warnings, ["The number after 'C' is ignored: 'C8'"])
    })
    it('reads C, C1 and C2 without a warning', () => {
        for (const chart of ['C,E', 'C1,E', 'C2,E']) assert.deepEqual(build(chart).warnings, [])
    })
    it("puts an x after a segment's end on the head", () => {
        assert.deepEqual(build('3-7x[4:1],E').level, build('3x-7[4:1],E').level)
        assert.deepEqual(build('3-7x[4:1],E').warnings, [])
        assert.deepEqual(build('3x-7x[4:1],E').warnings, ["'x' given more than once: '3x-7x[4:1]'"])
    })
    it("drops head options before a later track's shape, with a warning", () => {
        assert.deepEqual(build('1-4[4:3]*b-6[8:5],E').level, build('1-4[4:3]*-6[8:5],E').level)
        assert.deepEqual(build('1-4[4:3]*b-6[8:5],E').warnings, ["'b' before a '*' track's shape does nothing: '1-4[4:3]*b-6[8:5]'"])
    })
})
