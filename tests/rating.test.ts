import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { levelRating, newVersions, playerRating } from '../src/scoring/rating.js'

/** Achievement in the score's units (0.0001%). */
const pct = (percent: number) => Math.round(percent * 10_000)

describe('a level’s rating', () => {
    it("matches dxrating.net's worked example, a 14.7 at each rank", () => {
        const at = (percent: number) => levelRating(14.7, pct(percent), 'NONE')
        assert.deepEqual([100.5, 100, 99.5, 99, 98, 97, 94, 90, 80].map(at), [330, 317, 308, 302, 292, 285, 232, 201, 159])
    })
    it('adds 1 for an ALL PERFECT (AP or AP+), nothing for a full combo', () => {
        assert.equal(levelRating(14.7, pct(100.5), 'AP'), 331)
        assert.equal(levelRating(14.7, pct(100.5), 'AP_PLUS'), 331)
        assert.equal(levelRating(14.7, pct(100.5), 'FC_PLUS'), 330)
    })
    it('counts nothing above 100.5%, floors, and takes the coefficient of the rank the achievement reaches', () => {
        assert.equal(levelRating(14.7, pct(101), 'NONE'), 330)
        // 13.0 × 0.99 × 20.8 = 267.696: floored, not rounded.
        assert.equal(levelRating(13, pct(99), 'NONE'), 267)
        // 99.9999% is SS+ (21.1), 100.0% SSS (21.6).
        assert.equal(levelRating(14, pct(99.9999), 'NONE'), Math.floor(14 * 0.999999 * 21.1))
        assert.equal(levelRating(14, pct(100), 'NONE'), Math.floor(14 * 21.6))
        assert.equal(levelRating(14, pct(49.9999), 'NONE'), Math.floor(14 * 0.499999 * 5), 'D')
        assert.equal(levelRating(14, 0, 'NONE'), 0)
    })
})

describe("a player's rating", () => {
    const best = (name: string, internal: number, percent: number, isNew: boolean, grade = 'NONE') => ({
        levelName: name,
        internalLevel: internal,
        achievementUnits: pct(percent),
        topGrade: grade,
        isNew,
    })
    it('adds the best 15 new levels and the best 35 old ones, highest first', () => {
        const bests = [
            ...Array.from({ length: 20 }, (_, i) => best(`new${i}`, 10 + i * 0.1, 100.5, true)),
            ...Array.from({ length: 40 }, (_, i) => best(`old${i}`, 8 + i * 0.1, 100.5, false)),
        ]
        const r = playerRating(bests)
        assert.equal(r.newest.length, 15)
        assert.equal(r.oldest.length, 35)
        assert.deepEqual(
            r.newest.slice(0, 2).map((b) => b.levelName),
            ['new19', 'new18'],
        )
        assert.deepEqual(
            r.oldest.slice(0, 1).map((b) => b.levelName),
            ['old39'],
        )
        assert.ok(!r.oldest.some((b) => b.levelName.startsWith('new')), 'a 16th new level is not counted among the old')
        assert.equal(
            r.rating,
            [...r.newest, ...r.oldest].reduce((n, b) => n + b.rating, 0),
        )
        assert.equal(r.newest[0]!.rating, levelRating(11.9, pct(100.5), 'NONE'))
    })
    it('takes what there is when fewer were played, and is 0 without bests', () => {
        const r = playerRating([best('a', 14.7, 100.5, true, 'AP'), best('b', 14.7, 99, false)])
        assert.deepEqual([r.rating, r.newest.length, r.oldest.length], [331 + 302, 1, 1])
        assert.deepEqual(playerRating([]), { rating: 0, newest: [], oldest: [] })
    })
})

describe('new versions', () => {
    const order = ['FESTiVAL', 'BUDDiES', 'PRiSM', 'PRiSM+', 'CiRCLE', 'CiRCLE+', 'MAGiCAL']
    it('are the current version and, from CiRCLE on, the one before', () => {
        assert.deepEqual([...newVersions(order, 'MAGiCAL')], ['MAGiCAL', 'CiRCLE+'])
        assert.deepEqual([...newVersions(order, 'CiRCLE')], ['CiRCLE', 'PRiSM+'])
        assert.deepEqual([...newVersions(order, 'PRiSM+')], ['PRiSM+'])
        assert.deepEqual([...newVersions(order, undefined)], [])
    })
})
