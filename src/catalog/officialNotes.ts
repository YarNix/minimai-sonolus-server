// zetaraku's official note counts against ours (the converter's `countNotes`).
import type { NoteCounts } from 'sonolus-minimai-engine'

type OfficialCounts = Partial<Record<keyof NoteCounts | 'total', number | null>>

/** Official counts, or undefined without a total (utage); a missing type counts 0. */
export const officialNotes = (official: OfficialCounts | undefined): NoteCounts | undefined =>
    typeof official?.total === 'number'
        ? {
              tap: official.tap ?? 0,
              hold: official.hold ?? 0,
              slide: official.slide ?? 0,
              touch: official.touch ?? 0,
              break: official.break ?? 0,
          }
        : undefined

/** `ours` less `official`, the types that differ only; undefined when they match or official counts are missing. */
export const notesDiffOf = (ours: NoteCounts, counts: OfficialCounts | undefined): Partial<NoteCounts> | undefined => {
    const official = officialNotes(counts)
    return official && countsDiff(ours, official)
}

/** `ours` less `official`, the types that differ only; undefined when they match. */
export const countsDiff = (ours: NoteCounts, official: NoteCounts): Partial<NoteCounts> | undefined => {
    const diff: Partial<NoteCounts> = {}
    for (const type of Object.keys(ours) as (keyof NoteCounts)[])
        if (ours[type] !== official[type]) diff[type] = ours[type] - official[type]
    return Object.keys(diff).length ? diff : undefined
}
