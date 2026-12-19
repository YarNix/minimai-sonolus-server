// The levels a catalog run changed, kept in its activity row (`detail.levels`) so its log post can list them: each as
// a reference with enough to show it by after the level itself is gone.
import { type Catalog, type Chart, type Song, difficultyLabel } from '../catalog/schema.js'
import type { BoardChanges } from '../db/levels.js'

/** A level as the log keeps it: its name, and what shows it when it's no longer served. */
export type LevelRef = { name: string; title: string; artist: string; difficulty: string; level: string }

export type ChangeList = 'added' | 'removed' | 'unbuildable' | 'fixed' | 'archived' | 'reopened'

/** A run's lists, empty ones left out. */
export type LevelChanges = Partial<Record<ChangeList, LevelRef[]>>

/** The lists in the order the log post shows them, with their section titles (English for now). */
export const CHANGE_LISTS: readonly { list: ChangeList; title: { en: string } }[] = [
    { list: 'added', title: { en: 'New levels' } },
    { list: 'removed', title: { en: 'Removed levels' } },
    { list: 'unbuildable', title: { en: 'Newly unbuildable' } },
    { list: 'fixed', title: { en: 'Fixed' } },
    { list: 'archived', title: { en: 'Archived boards' } },
    { list: 'reopened', title: { en: 'Reopened boards' } },
]

const levelsOf = (catalog: Catalog | undefined) =>
    new Map((catalog?.songs ?? []).flatMap((song) => song.charts.map((chart) => [chart.name, { song, chart }] as const)))

/** The level names `next` has that `previous` hadn't, and those it lost. */
export const levelNamesDiff = (previous: Catalog | undefined, next: Catalog) => {
    const [before, after] = [levelsOf(previous), levelsOf(next)]
    return {
        added: [...after.keys()].filter((name) => !before.has(name)),
        removed: [...before.keys()].filter((name) => !after.has(name)),
    }
}

const refOf = ({ song, chart }: { song: Song; chart: Chart }): LevelRef => ({
    name: chart.name,
    title: song.title,
    artist: song.artist,
    difficulty: difficultyLabel(song, chart),
    level: chart.level,
})

/**
 * A run's lists: removed levels from `previous`, the rest from `next` (archived boards are on levels it still serves).
 * A name neither catalog has is dropped.
 */
export const levelChangesOf = (
    previous: Catalog | undefined,
    next: Catalog,
    names: { added: string[]; removed: string[]; newlyUnbuildable: string[]; fixed: string[] },
    boards: BoardChanges,
): LevelChanges => {
    const [before, after] = [levelsOf(previous), levelsOf(next)]
    const refs = (list: string[], from: typeof after) =>
        list.flatMap((name) => {
            const found = from.get(name)
            return found ? [refOf(found)] : []
        })
    const lists: [ChangeList, LevelRef[]][] = [
        ['added', refs(names.added, after)],
        ['removed', refs(names.removed, before)],
        ['unbuildable', refs(names.newlyUnbuildable, after)],
        ['fixed', refs(names.fixed, after)],
        ['archived', refs(boards.archived, after)],
        ['reopened', refs(boards.reopened, after)],
    ]
    return Object.fromEntries(lists.filter(([, list]) => list.length > 0))
}
