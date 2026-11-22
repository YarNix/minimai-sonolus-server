import type { NoteCounts } from '../catalog/schema.js'
import { type ArchetypeName, isArchetype, isHold, isSlide, isTap, isTouch, isTouchHold } from './archetypes.js'
import { SCORE_CONSTANTS, SCORE_RULES } from './scoring.generated.js'

export { SCORE_RULES_VERSION } from './scoring.generated.js'

type Rule = { scored: false } | { scored: true; weight: number; break: boolean }
type Kind = Exclude<keyof NoteCounts, 'break'>

/** The engine's scoring rule for an archetype. */
export const scoreRule = (archetype: ArchetypeName): Rule => SCORE_RULES[archetype]

/** The count a non-break note goes under, as the game's chart details show it: a touch hold is a hold. */
export const kindOf = (archetype: ArchetypeName): Kind | undefined =>
    isTap(archetype) ? 'tap' : isHold(archetype) || isTouchHold(archetype) ? 'hold' : isTouch(archetype) ? 'touch' : isSlide(archetype) ? 'slide' : undefined

/** Each kind's weight in the score. */
export const KIND_WEIGHTS: Record<Kind, number> = { tap: 1, touch: 1, hold: 2, slide: 3 }

/** Counts the scored notes as the game's chart details do: a slide once however many segments, any break note as a break. */
export const countNotes = (entities: { archetype: string }[]): NoteCounts => {
    const counts: NoteCounts = { tap: 0, hold: 0, slide: 0, touch: 0, break: 0 }
    for (const { archetype } of entities) {
        if (!isArchetype(archetype)) continue
        const rule = scoreRule(archetype)
        if (!rule.scored) continue
        const kind = kindOf(archetype)
        if (!kind) throw new Error(`${archetype} is scored but has no note kind: classify it in kindOf`)
        counts[rule.break ? 'break' : kind]++
    }
    return counts
}

/** Scored break slides, Wi-Fi included. */
export const countBreakSlides = (entities: readonly { archetype: string }[]) =>
    entities.filter(({ archetype }) => {
        if (!isArchetype(archetype)) return false
        const rule = scoreRule(archetype)
        return rule.scored && rule.break && kindOf(archetype) === 'slide'
    }).length

type OfficialCounts = Partial<Record<keyof NoteCounts | 'total', number | null>>

/** Official counts, or undefined without a total (utage); a missing type counts 0. */
export const officialNotes = (official: OfficialCounts | undefined): NoteCounts | undefined =>
    typeof official?.total === 'number'
        ? { tap: official.tap ?? 0, hold: official.hold ?? 0, slide: official.slide ?? 0, touch: official.touch ?? 0, break: official.break ?? 0 }
        : undefined

/** `ours` less `official`, the types that differ only; undefined when they match or official counts are missing. */
export const notesDiffOf = (ours: NoteCounts, counts: OfficialCounts | undefined): Partial<NoteCounts> | undefined => {
    const official = officialNotes(counts)
    if (!official) return undefined
    const diff: Partial<NoteCounts> = {}
    for (const type of Object.keys(ours) as (keyof NoteCounts)[]) if (ours[type] !== official[type]) diff[type] = ours[type] - official[type]
    return Object.keys(diff).length ? diff : undefined
}

export const totalNotes = (counts: NoteCounts) => counts.tap + counts.hold + counts.slide + counts.touch + counts.break

/** Notes that each report one final judgment in a completed play. */
export const scoredNotes = totalNotes

export type ScoreTotals = { base: number; bonus: number; dx: number }

/** A chart's maximum scores: the normal base times each non-break note's weight, a base and bonus per break, DX per note. */
export const scoreTotals = (counts: NoteCounts): ScoreTotals => {
    const { normalBase, breakBase, breakBonus, dx } = SCORE_CONSTANTS
    const weighted = (Object.keys(KIND_WEIGHTS) as Kind[]).reduce((sum, kind) => sum + KIND_WEIGHTS[kind] * counts[kind], 0)
    return {
        base: normalBase * weighted + breakBase * counts.break,
        bonus: breakBonus * counts.break,
        dx: dx * scoredNotes(counts),
    }
}
