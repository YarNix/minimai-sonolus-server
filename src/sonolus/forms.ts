import type { LocalizationText } from '@sonolus/core'
import type { ServerFormsModel } from '@sonolus/express'

import { CATEGORY_ORDER, type Catalog, type ChartType, SLOT_LABELS, SLOT_NAMES, TYPE_LABELS } from '../catalog/schema.js'
import {
    BPM_MAX,
    BPM_MIN,
    DEFAULT_QUERY,
    LEVEL_MAX,
    LEVEL_MIN,
    PROBLEMS,
    type Problem,
    type Query,
    REGION_FILTERS,
    type RegionFilter,
    SORTS,
    type Sort,
    compareLevels,
    difficultyKey,
    toEntries,
} from '../catalog/search.js'
import { REPLAY_SORTS, type ReplaySort } from '../db/results.js'
import {
    BPM_FROM,
    BPM_TO,
    DX_SCORE_HIGH,
    DX_SCORE_LOW,
    NOTES_DIFF,
    REGION_NAMES,
    UNBUILDABLE,
    UTAGE_TYPE,
    categoryName,
    inRegion,
    notInRegion,
} from './localization.js'
import { localized, withNote } from './text.js'

// Texts are Sonolus keys where Sonolus has one, so the app shows them in the player's language
// (src/sonolus/text.ts); the rest are ours, in English and Japanese (src/sonolus/localization.ts).

const regionTitle = (r: RegionFilter) => {
    if (r === 'any') return '#ANY'
    const name = REGION_NAMES[r.replace('!', '') as keyof typeof REGION_NAMES]
    return localized(r.startsWith('!') ? notInRegion(name) : inRegion(name))
}
/** `Rating (Descending)` and the like: a key, then another in parentheses. */
const TYPES: ChartType[] = ['dx', 'std', 'utage']

/**
 * A multi option's value names travel comma-separated, so a name must not hold a comma. Its values are an
 * object, which puts integer-like keys first, so level names carry a prefix (`lv13`) to keep their order.
 */
const LEVEL_PREFIX = 'lv'

const multi = (name: string, values: { name: string; title: LocalizationText }[]) => ({
    name,
    required: false,
    type: 'multi' as const,
    values: Object.fromEntries(values.map((v) => [v.name.replace(/,/g, ' '), { title: v.title, def: false }])),
})

const text = (name: string, placeholder: string) => ({
    name,
    required: false,
    type: 'text' as const,
    def: '',
    placeholder,
    limit: 100,
    shortcuts: [],
})

const slider = (name: string, def: number, min: number, max: number, step: number) => ({
    name,
    required: false,
    type: 'slider' as const,
    def,
    min,
    max,
    step,
})

const unique = <T>(values: (T | undefined)[]) => [...new Set(values.filter((v): v is T => v !== undefined))]

/**
 * The search form, with the categories, versions, levels and utage kinds the catalog has. An empty
 * multi selection means any; ranges at their ends do not filter (so charts with no level or BPM show).
 */
/**
 * One list of levels a catalog run changed (`list`, from its activity row `log`): what a log post's section links to.
 * Never offered. The post group has it too, because a section's link is written with its own group's forms.
 */
export const CATALOG_RUN_SEARCH = {
    title: '#LOG',
    requireConfirmation: false,
    options: {
        log: { name: '#LOG', required: false, type: 'text', def: '', placeholder: '#LOG', limit: 20, shortcuts: [] as string[] },
        list: { name: '#LIST', required: false, type: 'text', def: '', placeholder: '#LIST', limit: 20, shortcuts: [] as string[] },
    },
} as const

export const createSearches = (catalog: Catalog) => {
    const entries = toEntries(catalog.songs)
    const songs = unique(entries.map((e) => e.song))
    const versionOrder = catalog.versions ?? []
    const inOrder = (order: string[]) => (a: string, b: string) =>
        (order.indexOf(a) + 1 || Infinity) - (order.indexOf(b) + 1 || Infinity) || a.localeCompare(b)
    const versions = unique(songs.map((s) => s.version)).sort(inOrder(versionOrder))
    const difficulties = new Set(entries.map((e) => difficultyKey(e.song, e.chart)))
    const utageKinds = [...difficulties].filter((d) => !(SLOT_NAMES as readonly string[]).includes(d)).sort()

    return {
        search: {
            title: '#ADVANCED',
            icon: 'advanced',
            requireConfirmation: false,
            options: {
                keywords: text('#KEYWORDS', '#KEYWORDS_PLACEHOLDER'),
                random: { name: '#RANDOM', required: false, type: 'toggle', def: false },
                sort: {
                    name: '#SORT',
                    required: false,
                    type: 'select',
                    def: 'newest',
                    values: {
                        newest: '#NEWEST',
                        release: '#PUBLISHED',
                        levelHigh: withNote('#RATING', '#DESCENDING'),
                        levelLow: withNote('#RATING', '#ASCENDING'),
                        title: '#TITLE',
                    },
                },
                artist: text('#ARTISTS', '#ARTISTS_PLACEHOLDER'),
                designer: text('#AUTHOR', '#AUTHOR_PLACEHOLDER'),
                category: multi(
                    '#CATEGORY',
                    unique(songs.map((s) => s.category))
                        .sort(inOrder(CATEGORY_ORDER))
                        .map((c) => ({ name: c, title: categoryName(c) ?? c })),
                ),
                version: multi(
                    '#VERSION',
                    versions.map((v) => ({ name: v, title: v })),
                ),
                chartType: multi(
                    '#TYPE',
                    TYPES.map((t) => ({ name: t, title: t === 'utage' ? UTAGE_TYPE : TYPE_LABELS[t] })),
                ),
                difficulty: multi('#DIFFICULTY', [
                    ...SLOT_NAMES.flatMap((name, slot) => (difficulties.has(name) ? [{ name, title: SLOT_LABELS[slot]! }] : [])),
                    ...utageKinds.map((kind) => ({ name: kind, title: kind })),
                ]),
                level: multi(
                    '#LEVEL',
                    unique(entries.map((e) => e.chart.level))
                        .sort(compareLevels)
                        .map((level) => ({ name: `${LEVEL_PREFIX}${level}`, title: level })),
                ),
                levelFrom: slider('#RATING_MINIMUM', LEVEL_MIN, LEVEL_MIN, LEVEL_MAX, 0.1),
                levelTo: slider('#RATING_MAXIMUM', LEVEL_MAX, LEVEL_MIN, LEVEL_MAX, 0.1),
                bpmFrom: slider(localized(BPM_FROM), BPM_MIN, BPM_MIN, BPM_MAX, 5),
                bpmTo: slider(localized(BPM_TO), BPM_MAX, BPM_MIN, BPM_MAX, 5),
                region: {
                    name: '#REGION',
                    required: false,
                    type: 'select',
                    def: 'any',
                    values: Object.fromEntries(REGION_FILTERS.map((r) => [r, regionTitle(r)])),
                },
            },
        },
        /** What the Newest sections link to: the levels of the versions the rating counts new, no utage, each song at its hardest. */
        newest: {
            title: '#NEWEST',
            icon: 'clock',
            requireConfirmation: false,
            options: {},
        },
        /** What the Oldest section links to: the levels of the other versions, the same way. */
        oldest: {
            title: '#OLDEST',
            icon: 'clock',
            requireConfirmation: false,
            options: {},
        },
        /**
         * Levels, for admins and moderators: those of hidden songs, those that don't build, those whose note counts
         * differ from the official ones; nothing chosen is every kind.
         */
        problems: {
            title: '#MISCELLANEOUS',
            icon: 'warning',
            requireConfirmation: false,
            options: {
                kind: multi('#TYPE', [
                    { name: 'hidden', title: '#HIDDEN' },
                    { name: 'unbuildable', title: UNBUILDABLE },
                    { name: 'notesDiff', title: NOTES_DIFF },
                ]),
            },
        },
        catalogRun: CATALOG_RUN_SEARCH,
        /** Playlists, for admins and moderators: hidden songs and songs with a level that doesn't build. */
        hidden: {
            title: { en: 'Hidden', ja: '非表示' },
            icon: 'hide',
            requireConfirmation: false,
            options: {},
        },
    } satisfies ServerFormsModel
}

export type Searches = ReturnType<typeof createSearches>

const REPLAY_SORT_TITLES: Record<ReplaySort, string> = {
    newest: '#NEWEST',
    oldest: '#OLDEST',
    ratingHigh: withNote('#RATING', '#DESCENDING'),
    ratingLow: withNote('#RATING', '#ASCENDING'),
    // The achievement: what a leaderboard ranks by.
    rankHigh: withNote('#RANKING', '#DESCENDING'),
    rankLow: withNote('#RANKING', '#ASCENDING'),
    dxHigh: localized(DX_SCORE_HIGH),
    dxLow: localized(DX_SCORE_LOW),
    gradeHigh: withNote('#GRADE', '#DESCENDING'),
    gradeLow: withNote('#GRADE', '#ASCENDING'),
}

/** The replay list's Advanced search (the app adds the keyword search, `quick`). */
export const REPLAY_ADVANCED = {
    title: '#ADVANCED',
    icon: 'advanced' as const,
    requireConfirmation: false,
    options: {
        keywords: text('#KEYWORDS', '#KEYWORDS_PLACEHOLDER'),
        level: text('#LEVEL', '#LEVEL_PLACEHOLDER'),
        author: text('#AUTHOR', '#AUTHOR_PLACEHOLDER'),
        sort: {
            name: '#SORT',
            required: false,
            type: 'select' as const,
            def: 'newest',
            values: Object.fromEntries(REPLAY_SORTS.map((sort) => [sort, REPLAY_SORT_TITLES[sort]])),
        },
    },
}

export type ReplaySearch = { keywords: string; level: string; author: string; sort: ReplaySort }

/** Reads the replay list's keyword or Advanced search; undefined for any other. */
export const toReplaySearch = (search: { type: string; options: unknown }): ReplaySearch | undefined => {
    if (search.type !== 'quick' && search.type !== 'advanced') return undefined
    const o = (search.options ?? {}) as Record<string, unknown>
    return {
        keywords: string(o.keywords).trim(),
        level: string(o.level).trim(),
        author: string(o.author).trim(),
        sort: oneOf<ReplaySort>(REPLAY_SORTS, o.sort, 'newest'),
    }
}

const oneOf = <T extends string>(allowed: readonly T[], value: unknown, fallback: T): T =>
    allowed.includes(value as T) ? (value as T) : fallback

const chosen = (value: unknown) =>
    value && typeof value === 'object'
        ? Object.entries(value as Record<string, unknown>).flatMap(([name, on]) => (on === true ? [name] : []))
        : []

const number = (value: unknown, fallback: number) => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const string = (value: unknown) => (typeof value === 'string' ? value : '')

/** The kinds chosen in the #MISCELLANEOUS search; every kind when none is. */
export const toProblems = (options: unknown): Problem[] => {
    const kinds = chosen((options as { kind?: unknown } | undefined)?.kind).filter((k): k is Problem =>
        (PROBLEMS as readonly string[]).includes(k),
    )
    return kinds.length ? kinds : [...PROBLEMS]
}

/** Reads the parsed options of the search form, or the quick search's keywords. */
export const toQuery = (search: { type: string; options: unknown }): Query => {
    if (search.type === 'quick') return { ...DEFAULT_QUERY, keywords: string((search.options as { keywords?: unknown }).keywords) }
    const o = (search.options ?? {}) as Record<string, unknown>
    return {
        keywords: string(o.keywords),
        artist: string(o.artist),
        designer: string(o.designer),
        sort: oneOf<Sort>(SORTS, o.sort, DEFAULT_QUERY.sort),
        random: o.random === true,
        categories: chosen(o.category),
        versions: chosen(o.version),
        types: chosen(o.chartType).filter((t): t is ChartType => (TYPES as string[]).includes(t)),
        difficulties: chosen(o.difficulty),
        levels: chosen(o.level).map((name) => name.slice(LEVEL_PREFIX.length)),
        levelFrom: number(o.levelFrom, LEVEL_MIN),
        levelTo: number(o.levelTo, LEVEL_MAX),
        bpmFrom: number(o.bpmFrom, BPM_MIN),
        bpmTo: number(o.bpmTo, BPM_MAX),
        region: oneOf<RegionFilter>(REGION_FILTERS, o.region, 'any'),
    }
}
