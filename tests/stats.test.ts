import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { statsLines } from '../src/scoring/stats.js'

/** 100 notes: a DX maximum of 300. */
const notes = { tap: 100, hold: 0, slide: 0, touch: 0, break: 0 }
const best = (achievementUnits: number, topGrade: string, topDxScore: number) => ({
    levelName: 'level',
    achievementUnits,
    topGrade,
    topDxScore,
    notes,
})

describe('profile stats', () => {
    it('counts clears out of the levels served, then ranks, grades and DX stars, each "this or better"', () => {
        const lines = statsLines(
            [
                best(1_005_000, 'AP_PLUS', 300), // SSS+, AP+, 5✧
                best(1_000_000, 'FC', 288), // SSS, FC, 4✧ (96%)
                best(985_000, 'FC_PLUS', 270), // S+, FC+, 2✧ (90%)
                best(800_000, 'NONE', 100), // A: a clear, no stars
                best(799_999, 'NONE', 0), // not a clear
            ],
            12,
        )
        assert.deepEqual(lines, [
            '##LOCALIZE:{"en":"Levels Cleared: 4 / 12","ja":"クリアした譜面: 4 / 12"}',
            'SSS+ 1 | SSS 2 | SS+ 2 | SS 2 | S+ 3 | S 3',
            'AP+ 1 | AP 1 | FC+ 2 | FC 3',
            '5✧ 1 | 4✧ 2 | 3✧ 2 | 2✧ 3 | 1✧ 3',
        ])
    })
    it('shows zeros for a player with no best scores', () => {
        assert.deepEqual(statsLines([], 12), [
            '##LOCALIZE:{"en":"Levels Cleared: 0 / 12","ja":"クリアした譜面: 0 / 12"}',
            'SSS+ 0 | SSS 0 | SS+ 0 | SS 0 | S+ 0 | S 0',
            'AP+ 0 | AP 0 | FC+ 0 | FC 0',
            '5✧ 0 | 4✧ 0 | 3✧ 0 | 2✧ 0 | 1✧ 0',
        ])
    })
})
