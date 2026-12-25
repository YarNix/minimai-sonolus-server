// A player's profile stats: clears, then counts by rank, grade and DX stars, each one "this or better".
import { GRADES, type NoteCounts, totalNotes } from 'sonolus-minimai-engine'

import { LEVELS_CLEARED } from '../sonolus/localization.js'
import { labelledLocalized } from '../sonolus/text.js'
import { RANKS, dxStars } from './display.js'

export type ProfileBest = { levelName: string; achievementUnits: number; topGrade: string; topDxScore: number; notes: NoteCounts }

/** The lowest achievement of a clear: rank A. */
const CLEAR = RANKS.find(([, rank]) => rank === 'A')![0]
/** The ranks counted, from SSS+ down to S. */
const COUNTED_RANKS = RANKS.slice(0, RANKS.findIndex(([, rank]) => rank === 'S') + 1)
const GRADE_LABELS: [string, string][] = [
    ['AP_PLUS', 'AP+'],
    ['AP', 'AP'],
    ['FC_PLUS', 'FC+'],
    ['FC', 'FC'],
]
const gradeRank = (grade: string) => {
    const i = GRADES.indexOf(grade as (typeof GRADES)[number])
    return i < 0 ? GRADES.length : i
}

const line = (counts: [string, number][]) => counts.map(([label, n]) => `${label} ${n}`).join(' | ')

/** The description lines of a profile, from the player's best on each level served, out of the levels served. */
export const statsLines = (bests: readonly ProfileBest[], levelCount: number) => {
    const atLeast = (test: (b: ProfileBest) => boolean) => bests.filter(test).length
    return [
        labelledLocalized(LEVELS_CLEARED, `${atLeast((b) => b.achievementUnits >= CLEAR)} / ${levelCount}`),
        line(COUNTED_RANKS.map(([min, rank]) => [rank, atLeast((b) => b.achievementUnits >= min)])),
        line(GRADE_LABELS.map(([grade, label]) => [label, atLeast((b) => gradeRank(b.topGrade) <= gradeRank(grade))])),
        line([5, 4, 3, 2, 1].map((stars) => [`${stars}✧`, atLeast((b) => dxStars(b.topDxScore, totalNotes(b.notes)) >= stars)])),
    ]
}
