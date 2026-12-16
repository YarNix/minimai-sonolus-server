import { RANKS } from './display.js'

/** Each rank's coefficient (rank constant). */
const COEFFICIENTS: Record<string, number> = {
    'SSS+': 22.4,
    SSS: 21.6,
    'SS+': 21.1,
    SS: 20.8,
    'S+': 20.3,
    S: 20.0,
    AAA: 16.8,
    AA: 15.2,
    A: 13.6,
    BBB: 12.0,
    BB: 11.2,
    B: 9.6,
    C: 8.0,
    D: 5.0,
}

/** The achievement counted: 100.5%, in the score's units (0.0001%). */
const CAP = 1_005_000
const NEW_LEVELS = 15
const OLD_LEVELS = 35
/** From this version on, the version before the current one counts as new too. */
const PREVIOUS_COUNTS_FROM = 'CiRCLE'

const coefficientOf = (units: number) => COEFFICIENTS[(RANKS.find(([min]) => units >= min) ?? RANKS.at(-1)!)[1]]!

/**
 * ⌊ internal level × min(achievement, 100.5%) × coefficient ⌋, plus 1 for an AP or AP+. Worked in integers (tenths
 * of a level and of a coefficient), so the floor is exact.
 */
export const levelRating = (internalLevel: number, achievementUnits: number, topGrade: string) => {
    const units = Math.min(achievementUnits, CAP)
    const tenths = Math.round(internalLevel * 10) * units * Math.round(coefficientOf(units) * 10)
    return Math.floor(tenths / 100_000_000) + (topGrade === 'AP' || topGrade === 'AP_PLUS' ? 1 : 0)
}

export type RatingInput = { levelName: string; internalLevel: number; achievementUnits: number; topGrade: string; isNew: boolean }
export type RatedBest = RatingInput & { rating: number }

const byRating = (a: RatedBest, b: RatedBest) =>
    b.rating - a.rating || b.achievementUnits - a.achievementUnits || a.levelName.localeCompare(b.levelName)

/** The player's rating: the best 15 new levels and the best 35 old ones (each highest first), and their sum. */
export const playerRating = (bests: readonly RatingInput[]) => {
    const rated = bests.map((b) => ({ ...b, rating: levelRating(b.internalLevel, b.achievementUnits, b.topGrade) })).sort(byRating)
    const newest = rated.filter((b) => b.isNew).slice(0, NEW_LEVELS)
    const oldest = rated.filter((b) => !b.isNew).slice(0, OLD_LEVELS)
    return { rating: [...newest, ...oldest].reduce((n, b) => n + b.rating, 0), newest, oldest }
}

/** The versions whose levels are new: the current one and, from CiRCLE on, the one before it (in the catalog's order). */
export const newVersions = (order: readonly string[], current: string | undefined): ReadonlySet<string> => {
    if (current === undefined) return new Set()
    const currentIndex = order.indexOf(current)
    const ruleIndex = order.indexOf(PREVIOUS_COUNTS_FROM)
    const previous = currentIndex > 0 ? order[currentIndex - 1] : undefined
    // Versions before CiRCLE (or a catalog that doesn't list CiRCLE): the current version only.
    const previousCounts = ruleIndex >= 0 && currentIndex >= ruleIndex
    return new Set(previous !== undefined && previousCounts ? [current, previous] : [current])
}
