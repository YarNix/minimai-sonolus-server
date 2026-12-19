// The catalog update, in steps: build (files into the store, the next catalog; neither the database nor catalog.json
// is written), review (the diff against the catalog served and the guards), then apply (record songs and levels,
// settle boards, keep the catalog, write catalog.json). A build waiting for review is "staged"; each applied catalog
// is kept, so an admin can roll back to it.
import { existsSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { validateCatalog } from '../catalog/load.js'
import type { Catalog, Chart } from '../catalog/schema.js'
import type { Config } from '../config.js'
import type { Database, Queryable } from '../db/database.js'
import { recordLevels } from '../db/levels.js'
import { type ResourceRow, saveResources } from '../db/resources.js'
import type { DriveSource } from '../drive/source.js'
import type { NotesCheck } from '../ingest/ingest.js'
import { type IngestOptions, runIngest } from '../ingest/run.js'
import type { ObjectStore } from '../storage/objectStore.js'
import type { Activity, Actor } from './activity.js'
import { levelChangesOf, levelNamesDiff } from './levelChanges.js'
import type { MaintenanceJob, MaintenanceStep } from './maintenance.js'

/** Applied catalogs kept for rolling back. */
export const KEEP_APPLIED = 5
/** More levels than this on new notes in one update, without a new converter: a guard fails. */
const MANY_NOTES_CHANGES = 20

/** Where staged and applied catalogs are kept: `catalogs/` beside catalog.json. */
export const catalogsDir = (config: Pick<Config, 'catalogPath'>) => join(dirname(config.catalogPath), 'catalogs')

/** Builds the next catalog without applying it. */
export const buildCatalog = (
    config: Config,
    deps: { drive: DriveSource; store: ObjectStore; db?: Database },
    options: Omit<IngestOptions, 'apply'>,
) => runIngest(config, deps, { ...options, apply: false })

export type CatalogDiff = {
    newSongs: string[]
    removedSongs: string[]
    /** Levels known before on other notes or rules: their open board would be archived, with its records. */
    notesChanged: { level: string; board?: number; records: number }[]
    newLevels: number
    /** The names of the levels added and removed. A staged diff saved before these were kept has neither. */
    addedLevels: string[]
    removedLevels: string[]
    /** Levels whose data changes with the same notes. */
    dataChanged: number
    newlyUnbuildable: string[]
    fixed: string[]
    /** Songs whose title, artist, BPM or version change. */
    metadata: string[]
}

const chartsOf = (catalog: Catalog | undefined) => new Map((catalog?.songs ?? []).flatMap((s) => s.charts.map((c) => [c.name, c] as const)))
const notesOf = (c: Chart, rules: string | undefined) => (c.unbuildable ? null : c.notesHash ? `${c.notesHash}|${rules ?? ''}` : undefined)

/** What applying `next` over `previous` would change; with a database, the records on the boards it would archive. */
export const diffCatalog = async (previous: Catalog | undefined, next: Catalog, db?: Queryable): Promise<CatalogDiff> => {
    const before = new Map((previous?.songs ?? []).map((s) => [s.songKey, s]))
    const after = new Map(next.songs.map((s) => [s.songKey, s]))
    const oldCharts = chartsOf(previous)
    const names = levelNamesDiff(previous, next)
    const changed: string[] = []
    let newLevels = 0
    let dataChanged = 0
    const newlyUnbuildable: string[] = []
    const fixed: string[] = []
    for (const song of next.songs)
        for (const chart of song.charts) {
            const old = oldCharts.get(chart.name)
            if (!old) {
                newLevels++
                continue
            }
            if (chart.unbuildable && !old.unbuildable) newlyUnbuildable.push(chart.name)
            if (!chart.unbuildable && old.unbuildable) fixed.push(chart.name)
            const was = notesOf(old, previous?.scoreRules)
            const now = notesOf(chart, next.scoreRules)
            if (was !== undefined && now !== undefined && was !== now) changed.push(chart.name)
            else if (old.contentHash && chart.contentHash && old.contentHash !== chart.contentHash) dataChanged++
        }
    const boards =
        db && changed.length
            ? await db.query<{ level_name: string; id: string | number; records: string | number }>(
                  `select b.level_name, b.id, (select count(*) from best_scores s where s.leaderboard_id = b.id) as records
                 from leaderboards b where b.level_name = any($1::text[]) and not b.archived`,
                  [changed],
              )
            : []
    const boardOf = new Map(boards.map((b) => [b.level_name, b]))
    const metadata = next.songs.flatMap((s) => {
        const old = before.get(s.songKey)
        return old && (old.title !== s.title || old.artist !== s.artist || old.bpm !== s.bpm || old.version !== s.version)
            ? [s.songKey]
            : []
    })
    return {
        newSongs: next.songs.filter((s) => !before.has(s.songKey)).map((s) => s.songKey),
        removedSongs: (previous?.songs ?? []).filter((s) => !after.has(s.songKey)).map((s) => s.songKey),
        notesChanged: changed.map((level) => {
            const b = boardOf.get(level)
            return { level, ...(b ? { board: Number(b.id) } : {}), records: b ? Number(b.records) : 0 }
        }),
        newLevels,
        addedLevels: names.added,
        removedLevels: names.removed,
        dataChanged,
        newlyUnbuildable,
        fixed,
        metadata,
    }
}

export type Guard = { name: string; failed: boolean; detail: string }

const unbuildableCount = (catalog: Catalog | undefined) =>
    (catalog?.songs ?? []).flatMap((s) => s.charts).filter((c) => c.unbuildable).length

/**
 * The checks a scheduled update must pass to apply by itself: unbuildable charts don't rise, exact zetaraku matches
 * don't fall, not many levels move to new notes without a new converter (scoring rules), and no board with records is
 * archived. `before` is the notes check of the catalog applied last (none known: that guard passes).
 */
export const guardsOf = (
    previous: Catalog | undefined,
    next: Catalog,
    diff: CatalogDiff,
    checks: { before?: NotesCheck; after: NotesCheck },
): Guard[] => {
    const [wasUnbuildable, isUnbuildable] = [unbuildableCount(previous), unbuildableCount(next)]
    const withRecords = diff.notesChanged.filter((c) => c.records > 0)
    const sameRules = (previous?.scoreRules ?? next.scoreRules) === next.scoreRules
    return [
        // Without a catalog before there is nothing to compare.
        {
            name: 'unbuildable charts rising',
            failed: previous !== undefined && isUnbuildable > wasUnbuildable,
            detail: `${wasUnbuildable} → ${isUnbuildable}`,
        },
        {
            name: 'exact zetaraku matches falling',
            failed: checks.before !== undefined && checks.after.exact < checks.before.exact,
            detail: checks.before ? `${checks.before.exact} → ${checks.after.exact}` : `${checks.after.exact} (none to compare)`,
        },
        {
            name: 'many levels on new notes',
            failed: sameRules && diff.notesChanged.length > MANY_NOTES_CHANGES,
            detail: `${diff.notesChanged.length} levels`,
        },
        {
            name: 'boards with records archived',
            failed: withRecords.length > 0,
            detail: withRecords.length ? withRecords.map((c) => `${c.level} (${c.records})`).join(', ') : 'none',
        },
    ]
}

/** The diff in a few lines, for the catalog post and the activity log. */
export const describeCatalogDiff = (d: CatalogDiff) => [
    `${d.newSongs.length} new songs, ${d.removedSongs.length} removed; ${d.newLevels} new levels`,
    `${d.notesChanged.length} levels on new notes (${d.notesChanged.filter((c) => c.records > 0).length} boards with records archived), ${d.dataChanged} with new data on the same notes`,
    `${d.newlyUnbuildable.length} newly unbuildable, ${d.fixed.length} fixed; ${d.metadata.length} songs with new metadata`,
]

export type Staged = {
    runId: string
    builtAt: string
    catalog: Catalog
    levelData: ResourceRow[]
    notesCheck: NotesCheck
    diff: CatalogDiff
    guards: Guard[]
}

const STAGED = 'staged.json'

export const writeStaged = async (dir: string, staged: Staged) => {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, STAGED), JSON.stringify(staged))
}

export const readStaged = async (dir: string): Promise<Staged | undefined> =>
    existsSync(join(dir, STAGED)) ? (JSON.parse(await readFile(join(dir, STAGED), 'utf8')) as Staged) : undefined

export const discardStaged = (dir: string) => rm(join(dir, STAGED), { force: true })

export type Applied = { runId: string; appliedAt: string; catalog: Catalog; notesCheck?: NotesCheck }

const appliedFile = (dir: string, runId: string) => join(dir, `applied-${runId.replace(/[^\w.-]/g, '_')}.json`)

/**
 * Applies a catalog: records the level data rows, the songs and levels, and settles boards (one transaction for
 * those), keeps the catalog for rolling back (the last 5), then writes catalog.json. Returns the board changes.
 */
export const applyCatalog = async (
    target: { db?: Database; catalogPath: string; dir: string },
    c: { runId: string; catalog: Catalog; levelData?: ResourceRow[]; notesCheck?: NotesCheck },
) => {
    let boardChanges = { archived: [] as string[], reopened: [] as string[] }
    if (target.db) {
        if (c.levelData?.length) await saveResources(target.db, c.levelData)
        boardChanges = await recordLevels(target.db, c.catalog)
    }
    await mkdir(target.dir, { recursive: true })
    const applied: Applied = {
        runId: c.runId,
        appliedAt: new Date().toISOString(),
        catalog: c.catalog,
        ...(c.notesCheck ? { notesCheck: c.notesCheck } : {}),
    }
    await writeFile(appliedFile(target.dir, c.runId), JSON.stringify(applied))
    for (const old of (await listApplied(target.dir, Infinity)).slice(KEEP_APPLIED))
        await rm(appliedFile(target.dir, old.runId), { force: true })
    await mkdir(dirname(target.catalogPath), { recursive: true })
    await writeFile(target.catalogPath, JSON.stringify(c.catalog, null, 2))
    return boardChanges
}

/** The applied catalogs kept, the latest applied first. */
export const listApplied = async (dir: string, limit = KEEP_APPLIED) => {
    if (!existsSync(dir)) return []
    const files = (await readdir(dir)).filter((f) => f.startsWith('applied-') && f.endsWith('.json'))
    const all = await Promise.all(
        files.map(async (f) => {
            const a = JSON.parse(await readFile(join(dir, f), 'utf8')) as Applied
            return {
                runId: a.runId,
                appliedAt: a.appliedAt,
                songs: a.catalog.songs.length,
                ...(a.notesCheck ? { notesCheck: a.notesCheck } : {}),
            }
        }),
    )
    return all.sort((a, b) => b.appliedAt.localeCompare(a.appliedAt)).slice(0, limit)
}

export const readApplied = async (dir: string, runId: string): Promise<Applied | undefined> => {
    const file = appliedFile(dir, runId)
    return existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Applied) : undefined
}

/** A catalog with one song built again in place of its old self (re-ingesting one song). */
export const withSong = (catalog: Catalog, song: Catalog['songs'][number]): Catalog => ({
    ...catalog,
    songs: catalog.songs.some((s) => s.songKey === song.songKey)
        ? catalog.songs.map((s) => (s.songKey === song.songKey ? song : s))
        : [...catalog.songs, song],
})

export type CatalogStepsDeps = {
    config: Config
    /** The folder of songs to build from (Drive or local, `createDrive`), made for each run. */
    drive: () => DriveSource
    store: ObjectStore
    db?: Database
    /** The catalog served now; none before the first. */
    served: () => Catalog | undefined
    /** Serves a catalog just applied. */
    reload: (catalog: Catalog) => void
    /** Refreshes songs.json from Drive, before a build; returns a summary. */
    songData?: (log: (line: string) => void) => Promise<string>
    activity?: Activity
}

const newRunId = () => new Date().toISOString().replace(/[:.]/g, '-')

/** The steps of each kind of run (`MaintenanceJob`), for `Maintenance`. */
export const catalogSteps =
    (deps: CatalogStepsDeps) =>
    (job: MaintenanceJob, actor: Actor): MaintenanceStep[] => {
        const dir = catalogsDir(deps.config)
        const target = { ...(deps.db ? { db: deps.db } : {}), catalogPath: deps.config.catalogPath, dir }
        const note = (
            kind: 'catalog.stage' | 'catalog.apply' | 'catalog.rollback' | 'song.reingest',
            title: string,
            more: { summary?: string; detail?: Record<string, unknown>; target?: string } = {},
        ) => deps.activity?.write({ actor, kind, title, ...more })
        const boardChangesLine = (s: { archived: string[]; reopened: string[] }) =>
            `boards: ${s.archived.length} archived, ${s.reopened.length} reopened`
        /** Applies a catalog over the one served; returns its board changes and the levels it changed, for the log. */
        const apply = async (
            c: { runId: string; catalog: Catalog; levelData?: ResourceRow[]; notesCheck?: NotesCheck },
            diff: Pick<CatalogDiff, 'newlyUnbuildable' | 'fixed'>,
        ) => {
            const before = deps.served()
            const boardChanges = await applyCatalog(target, c)
            deps.reload(c.catalog)
            const names = { ...levelNamesDiff(before, c.catalog), newlyUnbuildable: diff.newlyUnbuildable, fixed: diff.fixed }
            return { ...boardChanges, levels: levelChangesOf(before, c.catalog, names, boardChanges) }
        }
        const songData: MaintenanceStep[] = deps.songData ? [{ name: 'song data', run: deps.songData }] : []

        if (job.kind === 'update' || job.kind === 'build') {
            let staged: Staged | undefined
            return [
                ...songData,
                {
                    name: 'build',
                    run: async (log) => {
                        const built = await buildCatalog(
                            deps.config,
                            { drive: deps.drive(), store: deps.store, ...(deps.db ? { db: deps.db } : {}) },
                            { all: deps.config.maintenanceScope === 'all', log },
                        )
                        const previous = deps.served()
                        const diff = await diffCatalog(previous, built.catalog, deps.db)
                        const [last] = await listApplied(dir, 1)
                        const guards = guardsOf(previous, built.catalog, diff, {
                            ...(last?.notesCheck ? { before: last.notesCheck } : {}),
                            after: built.notesCheck,
                        })
                        staged = {
                            runId: newRunId(),
                            builtAt: new Date().toISOString(),
                            catalog: built.catalog,
                            levelData: built.levelData,
                            notesCheck: built.notesCheck,
                            diff,
                            guards,
                        }
                        for (const line of describeCatalogDiff(diff)) log(line)
                        return `${built.catalog.songs.length} songs; ${describeCatalogDiff(diff)[1]}`
                    },
                },
                {
                    name: 'apply',
                    run: async () => {
                        const s = staged!
                        const failed = s.guards.filter((g) => g.failed)
                        if (job.kind === 'build' || (job.apply === 'guarded' && failed.length > 0)) {
                            await writeStaged(dir, s)
                            const why = job.kind === 'build' ? 'built only' : failed.map((g) => g.name).join(', ')
                            await note('catalog.stage', `Catalog staged for review: ${why}`, {
                                summary: describeCatalogDiff(s.diff).join('\n'),
                                detail: { runId: s.runId, guards: s.guards },
                            })
                            return `staged for review: ${why}`
                        }
                        const boardChanges = await apply(s, s.diff)
                        await discardStaged(dir)
                        await note('catalog.apply', `Catalog applied: ${s.catalog.songs.length} songs, ${boardChangesLine(boardChanges)}`, {
                            summary: describeCatalogDiff(s.diff).join('\n'),
                            detail: { runId: s.runId, levels: boardChanges.levels },
                        })
                        return `applied: ${boardChangesLine(boardChanges)}`
                    },
                },
            ]
        }
        if (job.kind === 'applyStaged')
            return [
                {
                    name: 'apply staged',
                    run: async () => {
                        const s = await readStaged(dir)
                        if (!s) throw new Error('nothing is staged')
                        const boardChanges = await apply(s, s.diff)
                        await discardStaged(dir)
                        await note(
                            'catalog.apply',
                            `Staged catalog applied: ${s.catalog.songs.length} songs, ${boardChangesLine(boardChanges)}`,
                            {
                                summary: describeCatalogDiff(s.diff).join('\n'),
                                detail: { runId: s.runId, levels: boardChanges.levels },
                            },
                        )
                        return `applied ${s.runId}: ${boardChangesLine(boardChanges)}`
                    },
                },
            ]
        if (job.kind === 'rollback')
            return [
                {
                    name: 'roll back',
                    run: async () => {
                        const a = await readApplied(dir, job.runId)
                        if (!a) throw new Error(`no applied catalog ${job.runId}`)
                        const diff = await diffCatalog(deps.served(), a.catalog, deps.db)
                        const boardChanges = await apply(a, diff)
                        await note('catalog.rollback', `Catalog rolled back to ${a.runId}: ${boardChangesLine(boardChanges)}`, {
                            summary: describeCatalogDiff(diff).join('\n'),
                            detail: { runId: a.runId, levels: boardChanges.levels },
                        })
                        return `rolled back to ${a.runId}: ${boardChangesLine(boardChanges)}`
                    },
                },
            ]
        return [
            {
                name: 're-ingest',
                run: async (log) => {
                    const current = deps.served()
                    if (!current) throw new Error('no catalog is served to put the song in')
                    const built = await runIngest(
                        deps.config,
                        { drive: deps.drive(), store: deps.store, ...(deps.db ? { db: deps.db } : {}) },
                        { all: true, only: job.folderId, log },
                    )
                    const song = built.catalog.songs.find((x) => x.folderId === job.folderId)
                    if (!song) throw new Error(`folder ${job.folderId} built no song`)
                    const next = withSong(current, song)
                    const errors = validateCatalog(next)
                    if (errors.length) throw new Error(`the catalog with it is invalid: ${errors.slice(0, 3).join('; ')}`)
                    const diff = await diffCatalog(current, next, deps.db)
                    const boardChanges = await apply({ runId: newRunId(), catalog: next, levelData: built.levelData }, diff)
                    await note('song.reingest', `${song.title} re-ingested: ${boardChangesLine(boardChanges)}`, {
                        target: song.songKey,
                        summary: describeCatalogDiff(diff).join('\n'),
                        detail: { folderId: job.folderId, levels: boardChanges.levels },
                    })
                    return `${song.songKey}: ${boardChangesLine(boardChanges)}`
                },
            },
        ]
    }
