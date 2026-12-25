// A score as the game shows it: achievement with its rank, DX score with its stars, and the clear grade.
import { SCORE_CONSTANTS } from 'sonolus-minimai-engine'

import { RATING } from '../sonolus/localization.js'
import { labelledLocalized } from '../sonolus/text.js'

/** Lowest achievement for each rank, in 0.0001% units, highest first. */
export const RANKS: [number, string][] = [
    [1_005_000, 'SSS+'],
    [1_000_000, 'SSS'],
    [995_000, 'SS+'],
    [990_000, 'SS'],
    [980_000, 'S+'],
    [970_000, 'S'],
    [940_000, 'AAA'],
    [900_000, 'AA'],
    [800_000, 'A'],
    [750_000, 'BBB'],
    [700_000, 'BB'],
    [600_000, 'B'],
    [500_000, 'C'],
    [0, 'D'],
]

/** A rating as a tag or a line: `Rating: 330`, in English or Japanese. */
export const ratingText = (rating: number) => labelledLocalized(RATING, rating)

/** Lowest share of the maximum DX score for each star count, highest first. */
const DX_STARS: [number, number][] = [
    [0.97, 5],
    [0.95, 4],
    [0.93, 3],
    [0.9, 2],
    [0.85, 1],
]

/** The clear grade as the game shows it: `AP+`, `FC`; none below a full combo. */
export const GRADE_LABELS: Record<string, string> = { AP_PLUS: 'AP+', AP: 'AP', FC_PLUS: 'FC+', FC: 'FC' }

/** An achievement in 0.0001% units, as the game shows it: `97.1562%`. */
export const achievementText = (units: number) => `${(units / 10_000).toFixed(4)}%`

export const rankOf = (units: number) => RANKS.find(([min]) => units >= min)![1]

/** Stars for a DX score out of the chart's maximum (3 for each note, a critical perfect's). */
export const dxStars = (dxScore: number, scoredNotes: number) => {
    const max = scoredNotes * SCORE_CONSTANTS.dx
    return max > 0 ? (DX_STARS.find(([share]) => dxScore >= share * max)?.[1] ?? 0) : 0
}

export type ShownScore = { achievementUnits: number; dxScore: number; grade: string }

/** `1438/1569 ✧✧`: earned out of the maximum, then the stars (none below 85%). Just the score when the note count is unknown. */
export const dxText = (dxScore: number, scoredNotes: number | undefined) => {
    if (scoredNotes === undefined) return String(dxScore)
    const stars = dxStars(dxScore, scoredNotes)
    return [`${dxScore}/${scoredNotes * SCORE_CONSTANTS.dx}`, ...(stars ? ['✧'.repeat(stars)] : [])].join(' ')
}

/** `97.1562% S`, `1438/1569 ✧✧` and the grade (`FC`), which is left out when there is none. */
export const scoreTags = (s: ShownScore, scoredNotes: number | undefined) => {
    return [
        `${achievementText(s.achievementUnits)} ${rankOf(s.achievementUnits)}`,
        dxText(s.dxScore, scoredNotes),
        ...(GRADE_LABELS[s.grade] ? [GRADE_LABELS[s.grade]!] : []),
    ]
}

/** A leaderboard record's score on one line: the grade when there is one, then `100.5000% SSS+`, then `1150/1200 ✧✧`. */
export const recordScoreText = (s: ShownScore, scoredNotes: number | undefined) =>
    [
        ...(GRADE_LABELS[s.grade] ? [GRADE_LABELS[s.grade]!] : []),
        `${achievementText(s.achievementUnits)} ${rankOf(s.achievementUnits)}`,
        dxText(s.dxScore, scoredNotes),
    ].join(' ')
