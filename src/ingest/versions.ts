// What changed for each level in an ingest, against the previous catalog, for the run's log. A level's notes
// (notesHash) or the engine's scoring rules changing moves it to another board: with a database, settling the
// boards archives its open one. A changed contentHash alone (count-in, metadata) keeps the board. The counts follow
// from the notes and the rules, so they are not compared on their own.
import type { Catalog, Chart } from '../catalog/schema.js'
import { SCORE_RULES_VERSION } from 'sonolus-minimai-engine'

/** `rules` is undefined only for a chart from a catalog older than `Catalog.scoreRules`: not compared. */
export type ChartVersion = { notesHash: string; contentHash: string; rules?: string }

export type VersionChange = { name: string; reason: 'new' | 'notes' | 'rules'; before?: ChartVersion; after: ChartVersion }

export type VersionDiff = {
    /** Levels new to the catalog, or on other notes or rules than before. */
    changes: VersionChange[]
    /** Levels whose served data changed with the same notes. */
    contentOnly: string[]
    unchanged: number
    /** Levels known before without a notesHash (a catalog older than 2026-11-20): not compared. */
    noEarlierHash: number
}

export const versionOf = (chart: Chart, rules: string | undefined): ChartVersion | undefined =>
    chart.notesHash && chart.contentHash ? { notesHash: chart.notesHash, contentHash: chart.contentHash, rules } : undefined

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
        else if (earlier.rules !== undefined && earlier.rules !== after.rules)
            diff.changes.push({ name: chart.name, reason: 'rules', before: earlier, after })
        else if (earlier.contentHash !== after.contentHash) diff.contentOnly.push(chart.name)
        else diff.unchanged++
    }
    return diff
}

/** The previous catalog's charts, by level name. */
export const versionsOfCatalog = (catalog: Catalog | undefined) =>
    new Map((catalog?.songs ?? []).flatMap((s) => s.charts).map((c) => [c.name, versionOf(c, catalog?.scoreRules)] as const))

const count = (diff: VersionDiff, reason: VersionChange['reason']) => diff.changes.filter((c) => c.reason === reason).length

/** One line for the run summary and the admin post. */
export const describeDiff = (diff: VersionDiff) =>
    [
        `levels against the previous catalog: ${count(diff, 'new')} new, ${count(diff, 'notes')} notes changed`,
        count(diff, 'rules') ? `${count(diff, 'rules')} under new scoring rules` : undefined,
        `${diff.contentOnly.length} data changed with the same notes, ${diff.unchanged} unchanged`,
        diff.noEarlierHash ? `${diff.noEarlierHash} not compared (no earlier notes hash)` : undefined,
    ]
        .filter(Boolean)
        .join(', ')

/** Changed levels (not new ones), for the log. */
export const changedLines = (diff: VersionDiff, limit = 20) => {
    const changed = diff.changes.filter((c) => c.reason !== 'new')
    const lines = changed.slice(0, limit).map((c) => `  ${c.name}: ${c.reason === 'rules' ? 'scoring rules changed' : 'notes changed'}`)
    if (changed.length > limit) lines.push(`  ... and ${changed.length - limit} more`)
    return lines
}
