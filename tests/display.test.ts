import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { dxStars, rankOf, ratingText, scoreTags } from '../src/scoring/display.js'

describe('score display', () => {
    it('labels a rating in English and Japanese, as Sonolus reads its own #RATING as a level difficulty', () => {
        assert.equal(ratingText(330), '##LOCALIZE:{"en":"Rating: 330","ja":"レーティング: 330"}')
    })
    it('ranks achievement at the game thresholds', () => {
        const cases: [number, string][] = [
            [1_010_000, 'SSS+'],
            [1_005_000, 'SSS+'],
            [1_004_999, 'SSS'],
            [1_000_000, 'SSS'],
            [999_999, 'SS+'],
            [995_000, 'SS+'],
            [990_000, 'SS'],
            [980_000, 'S+'],
            [970_000, 'S'],
            [969_999, 'AAA'],
            [940_000, 'AAA'],
            [900_000, 'AA'],
            [800_000, 'A'],
            [750_000, 'BBB'],
            [700_000, 'BB'],
            [600_000, 'B'],
            [500_000, 'C'],
            [499_999, 'D'],
            [0, 'D'],
        ]
        for (const [units, rank] of cases) assert.equal(rankOf(units), rank, String(units))
    })
    it('gives DX stars at 85, 90, 93, 95 and 97% of the maximum (3 a note)', () => {
        // 100 notes: 300 at most.
        const cases: [number, number][] = [
            [254, 0],
            [255, 1],
            [269, 1],
            [270, 2],
            [278, 2],
            [279, 3],
            [284, 3],
            [285, 4],
            [290, 4],
            [291, 5],
            [300, 5],
        ]
        for (const [dx, stars] of cases) assert.equal(dxStars(dx, 100), stars, String(dx))
        assert.equal(dxStars(0, 0), 0)
    })
    it('tags achievement and rank, DX score and stars, and the grade unless there is none', () => {
        assert.deepEqual(scoreTags({ achievementUnits: 972_500, dxScore: 851, grade: 'FC' }, 315), ['97.2500% S', '851/945 ✧✧', 'FC'])
        assert.deepEqual(scoreTags({ achievementUnits: 500_000, dxScore: 10, grade: 'NONE' }, 315), ['50.0000% C', '10/945'])
        assert.deepEqual(scoreTags({ achievementUnits: 1_000_000, dxScore: 900, grade: 'FC_PLUS' }, undefined), [
            '100.0000% SSS',
            '900',
            'FC+',
        ])
    })
})
