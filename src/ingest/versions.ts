// Which levels changed version in an ingest: against level_versions when there is a database, else against the
// previous catalog. A new board version starts when what the player has to do changes (notesHash), when the counts
// change under the same hash, or when the engine's scoring rules change (every chart then starts a new board). A
// changed contentHash alone (count-in, metadata) keeps the board.
import type { Catalog, Chart, NoteCounts } from '../catalog/schema.js'
import { SCORE_RULES_VERSION } from '../converter/notes.js'

/** `rules` is undefined only for a chart from a catalog older than `Catalog.scoreRules`: not compared. */
export type ChartVersion = { notesHash: string; contentHash: string; notes: NoteCounts; rules?: string }

export type VersionChange = { name: string; reason: 'new' | 'notes' | 'counts' | 'rules'; before?: ChartVersion; after: ChartVersion }

export type VersionDiff = {
    /** Levels that start a new board version (or their first). */
    changes: VersionChange[]
    /** Levels whose served data changed while the board stays. */
    contentOnly: string[]
    unchanged: number
    /** Levels known before without a notesHash (a catalog older than 2026-11-20): not compared. */
    noEarlierHash: number
}

export const versionOf = (chart: Chart, rules: string | undefined): ChartVersion | undefined =>
    chart.notesHash && chart.contentHash && chart.notes ? { notesHash: chart.notesHash, contentHash: chart.contentHash, notes: chart.notes, rules } : undefined

const sameCounts = (a: NoteCounts, b: NoteCounts) => (Object.keys(a) as (keyof NoteCounts)[]).every((k) => a[k] === b[k])

/**
 * `before` maps a level name to its last known version; a name mapped to undefined was known without a hash.
 * Charts that do not build have no version and are left out.
 */
export const diffVersions = (before: ReadonlyMap<string, ChartVersion | undefined>, catalog: Catalog): VersionDiff => {
    const diff: VersionDiff = { changes: [], contentOnly: [], unchanged: 0, noEarlierHash: 0 }
    const rules = catalog.scoreRules ?? SCORE_RULES_VERSION
    for (const chart of catalog.songs.flatMap((s) => s.charts)) {
        const after = versionOf(chart, rules)
        if (!after) continue
        if (!before.has(chart.name)) {
            diff.changes.push({ name: chart.name, reason: 'new', after })
            continue
        }
        const earlier = before.get(chart.name)
        if (!earlier) diff.noEarlierHash++
        else if (earlier.notesHash !== after.notesHash) diff.changes.push({ name: chart.name, reason: 'notes', before: earlier, after })
        else if (!sameCounts(earlier.notes, after.notes)) diff.changes.push({ name: chart.name, reason: 'counts', before: earlier, after })
        else if (earlier.rules !== undefined && earlier.rules !== after.rules) diff.changes.push({ name: chart.name, reason: 'rules', before: earlier, after })
        else if (earlier.contentHash !== after.contentHash) diff.contentOnly.push(chart.name)
        else diff.unchanged++
    }
    return diff
}

/** The stopgap without a database: the previous catalog's charts, by level name. */
export const versionsOfCatalog = (catalog: Catalog | undefined) =>
    new Map((catalog?.songs ?? []).flatMap((s) => s.charts).map((c) => [c.name, versionOf(c, catalog?.scoreRules)] as const))

const count = (diff: VersionDiff, reason: VersionChange['reason']) => diff.changes.filter((c) => c.reason === reason).length

/** One line for the run summary and the admin post. */
export const describeDiff = (diff: VersionDiff, against: string) =>
    [
        `board versions against ${against}: ${count(diff, 'new')} new levels, ${count(diff, 'notes')} notes changed, ${count(diff, 'counts')} counts changed`,
        count(diff, 'rules') ? `${count(diff, 'rules')} new boards for new scoring rules` : undefined,
        `${diff.contentOnly.length} data changed with the same notes, ${diff.unchanged} unchanged`,
        diff.noEarlierHash ? `${diff.noEarlierHash} not compared (no earlier notes hash)` : undefined,
    ]
        .filter(Boolean)
        .join(', ')

/** Changed levels (not new ones), for the log. */
export const changedLines = (diff: VersionDiff, limit = 20) => {
    const changed = diff.changes.filter((c) => c.reason !== 'new')
    const lines = changed.slice(0, limit).map((c) => `  ${c.name}: ${c.reason === 'rules' ? 'scoring rules changed' : `${c.reason} changed`}`)
    if (changed.length > limit) lines.push(`  ... and ${changed.length - limit} more`)
    return lines
}
