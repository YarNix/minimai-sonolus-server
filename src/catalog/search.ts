import { countsDiff } from './officialNotes.js'
import { type Chart, type ChartType, type Region, REGIONS, SLOT_NAMES, type Song } from './schema.js'

export type Entry = { song: Song; chart: Chart }

export const normalizeText = (text: string) => text.normalize('NFKC').toLowerCase()

export const searchText = (song: Song) =>
    normalizeText(
        [
            song.title,
            song.romanizedTitle,
            song.artist,
            song.romanizedArtist,
            song.designer,
            song.romanizedDesigner,
            ...(song.communityNames ?? []),
        ]
            .filter(Boolean)
            .join(' '),
    )

/** 13 -> 13, 13+ -> 13, 13.7 -> 13.7, anything without a number -> 0. */
export const parseRating = (level: string) => {
    const m = /^\s*(\d+(?:\.\d+)?)/.exec(level)
    return m ? Number(m[1]) : 0
}

export const ratingOf = (chart: Chart) => chart.internalLevelValue ?? parseRating(chart.level)

/** A utage chart's kind (【協】), otherwise its slot (`master`): the values of the difficulty filter. */
export const difficultyKey = (song: Song, chart: Chart) =>
    song.type === 'utage' || chart.label ? (chart.label ?? 'utage') : (SLOT_NAMES[chart.slot] ?? `slot${chart.slot}`)

/** Orders level strings as the game lists them: 12, 12?, 12+, 12+?, 13, ...; anything without a number last. */
export const compareLevels = (a: string, b: string) => {
    const key = (level: string) => {
        const m = /^(\d+)(\+?)(\??)$/.exec(level.trim())
        return m ? Number(m[1]) * 4 + (m[2] ? 2 : 0) + (m[3] ? 1 : 0) : Number.MAX_SAFE_INTEGER
    }
    return key(a) - key(b) || a.localeCompare(b)
}

/**
 * The songs as served: available ones an admin hasn't hidden, without the charts the converter rejects, and none left
 * without a chart.
 */
export const visibleSongs = (songs: Song[], hidden: ReadonlySet<string> = new Set()): Song[] =>
    songs.flatMap((song) => {
        if (song.status !== 'available' || hidden.has(song.songKey)) return []
        const charts = song.charts.filter((c) => c.unbuildable === undefined)
        if (charts.length === 0) return []
        return [charts.length === song.charts.length ? song : { ...song, charts }]
    })

/**
 * The songs with each overridden level's notes in place of Drive's: it builds (an admin's data makes an unbuildable
 * chart playable), and its notes, counts, notes hash and difference from the official counts are the override's.
 * Other songs are kept as they are.
 */
export const withLevelOverrides = (songs: Song[], overrides: ReadonlyMap<string, { notesHash: string; notes: Chart['notes'] }>): Song[] =>
    overrides.size === 0
        ? songs
        : songs.map((song) => {
              if (!song.charts.some((c) => overrides.has(c.name))) return song
              const charts = song.charts.map((chart) => {
                  const o = overrides.get(chart.name)
                  if (!o) return chart
                  const { unbuildable: _unbuildable, contentHash: _contentHash, notesDiff: _notesDiff, ...rest } = chart
                  const notesDiff = o.notes && chart.officialNotes && countsDiff(o.notes, chart.officialNotes)
                  return { ...rest, notes: o.notes, notesHash: o.notesHash, ...(notesDiff ? { notesDiff } : {}) }
              })
              return { ...song, charts }
          })

export const toEntries = (songs: Song[]): Entry[] => visibleSongs(songs).flatMap((song) => song.charts.map((chart) => ({ song, chart })))

/** Why a level isn't served: its song is hidden, it doesn't build, or both. */
export type StaffOnly = { hidden: boolean; unbuildable: boolean }

/** The levels only admins see: every level of an available song they hid, and every level that doesn't build. */
export const staffOnlyEntries = (songs: Song[], hidden: ReadonlySet<string>): (Entry & { staffOnly: StaffOnly })[] =>
    songs.flatMap((song) =>
        song.status !== 'available'
            ? []
            : song.charts.flatMap((chart) => {
                  const staffOnly = { hidden: hidden.has(song.songKey), unbuildable: chart.unbuildable !== undefined }
                  return staffOnly.hidden || staffOnly.unbuildable ? [{ song, chart, staffOnly }] : []
              }),
    )

/** What the #MISCELLANEOUS search finds: a hidden song's level, one that doesn't build, one whose note counts differ. */
export const PROBLEMS = ['hidden', 'unbuildable', 'notesDiff'] as const
export type Problem = (typeof PROBLEMS)[number]
export type Problems = Record<Problem, boolean>

/**
 * Every level of an available song with a problem, in catalog order: the staff-only ones (by name) and the visible ones
 * whose note counts differ (by name, so they share the served entries' objects).
 */
export const problemEntries = (
    songs: Song[],
    staffOnly: ReadonlyMap<string, Entry & { staffOnly: StaffOnly }>,
    visible: ReadonlyMap<string, Entry>,
): (Entry & { problems: Problems })[] =>
    songs.flatMap((song) =>
        song.status !== 'available'
            ? []
            : song.charts.flatMap((chart): (Entry & { problems: Problems })[] => {
                  const held = staffOnly.get(chart.name)
                  if (held)
                      return [
                          {
                              song: held.song,
                              chart: held.chart,
                              problems: { ...held.staffOnly, notesDiff: held.chart.notesDiff !== undefined },
                          },
                      ]
                  const entry = visible.get(chart.name)
                  return entry?.chart.notesDiff ? [{ ...entry, problems: { hidden: false, unbuildable: false, notesDiff: true } }] : []
              }),
    )

export const SORTS = ['newest', 'release', 'levelHigh', 'levelLow', 'title'] as const
export type Sort = (typeof SORTS)[number]
/** `jp` keeps charts in the Japanese version now, `!jp` those not in it. */
export type RegionFilter = 'any' | Region | `!${Region}`
export const REGION_FILTERS: RegionFilter[] = ['any', ...REGIONS, ...REGIONS.map((r) => `!${r}` as const)]

export type Query = {
    keywords: string
    artist: string
    designer: string
    sort: Sort
    /** Shuffled instead of sorted, the same order for one seed (see `runQuery`). */
    random: boolean
    /** Each list filters only when not empty. */
    categories: string[]
    versions: string[]
    types: ChartType[]
    difficulties: string[]
    levels: string[]
    levelFrom: number
    levelTo: number
    bpmFrom: number
    bpmTo: number
    region: RegionFilter
}

export const LEVEL_MIN = 1
export const LEVEL_MAX = 16
export const BPM_MIN = 0
export const BPM_MAX = 400

export const DEFAULT_QUERY: Query = {
    keywords: '',
    artist: '',
    designer: '',
    sort: 'newest',
    random: false,
    categories: [],
    versions: [],
    types: [],
    difficulties: [],
    levels: [],
    levelFrom: LEVEL_MIN,
    levelTo: LEVEL_MAX,
    bpmFrom: BPM_MIN,
    bpmTo: BPM_MAX,
    region: 'any',
}

const LEADING_TAG = /^[[(][^\])]{1,3}[\])]\s*/

/** Sorts [協] Love You and (宴) Love You among the L titles. */
const titleKey = (song: Song) => normalizeText(song.romanizedTitle ?? song.title).replace(LEADING_TAG, '')

export const compareFor = (sort: Sort): ((a: Entry, b: Entry) => number) => {
    const byTitle = (a: Entry, b: Entry) => titleKey(a.song).localeCompare(titleKey(b.song)) || a.chart.slot - b.chart.slot
    switch (sort) {
        case 'newest':
            return (a, b) => b.song.addedAt.localeCompare(a.song.addedAt) || byTitle(a, b)
        case 'release':
            return (a, b) => (b.song.releaseDate ?? '').localeCompare(a.song.releaseDate ?? '') || byTitle(a, b)
        case 'levelHigh':
            return (a, b) => ratingOf(b.chart) - ratingOf(a.chart) || byTitle(a, b)
        case 'levelLow':
            return (a, b) => ratingOf(a.chart) - ratingOf(b.chart) || byTitle(a, b)
        case 'title':
            return byTitle
    }
}

const inRegion = (chart: Chart, filter: RegionFilter) => {
    if (filter === 'any') return true
    if (filter.startsWith('!')) return !chart.regions?.includes(filter.slice(1) as Region)
    return chart.regions?.includes(filter as Region) ?? false
}

const includesText = (text: string | undefined, wanted: string) => !wanted || (text !== undefined && normalizeText(text).includes(wanted))

export const filterEntries = (entries: Entry[], query: Query, texts: WeakMap<Song, string>): Entry[] => {
    const terms = normalizeText(query.keywords).split(/\s+/).filter(Boolean)
    const artist = normalizeText(query.artist.trim())
    const designer = normalizeText(query.designer.trim())
    const sets = {
        categories: new Set(query.categories),
        versions: new Set(query.versions),
        types: new Set(query.types),
        difficulties: new Set(query.difficulties),
        levels: new Set(query.levels),
    }
    const levelNarrowed = query.levelFrom > LEVEL_MIN || query.levelTo < LEVEL_MAX
    const bpmNarrowed = query.bpmFrom > BPM_MIN || query.bpmTo < BPM_MAX
    const allows = <T>(set: Set<T>, value: T | undefined) => set.size === 0 || (value !== undefined && set.has(value))

    return entries.filter(({ song, chart }) => {
        if (!allows(sets.categories, song.category)) return false
        if (!allows(sets.versions, song.version)) return false
        if (!allows(sets.types, song.type)) return false
        if (!allows(sets.difficulties, difficultyKey(song, chart))) return false
        if (!allows(sets.levels, chart.level)) return false
        if (!inRegion(chart, query.region)) return false
        if (levelNarrowed) {
            const rating = ratingOf(chart)
            if (rating < query.levelFrom || rating > query.levelTo) return false
        }
        if (bpmNarrowed && (song.bpm === undefined || song.bpm < query.bpmFrom || song.bpm > query.bpmTo)) return false
        if (!includesText(song.artist, artist) && !includesText(song.romanizedArtist, artist)) return false
        if (!includesText(chart.designer, designer)) return false
        if (terms.length === 0) return true
        let text = texts.get(song)
        if (text === undefined) texts.set(song, (text = searchText(song)))
        return terms.every((t) => text.includes(t))
    })
}

/** A small seeded generator (mulberry32), so one seed always gives one order. */
const seeded = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), seed | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

export const shuffle = <T>(items: T[], seed: number) => {
    const random = seeded(seed)
    const result = [...items]
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1))
        ;[result[i], result[j]] = [result[j]!, result[i]!]
    }
    return result
}

/**
 * Filters, then sorts, or shuffles when `random` is set; one seed always gives one order. A random search's pages
 * carry their seed in the cursor, so a new search is a fresh shuffle and its pages follow one order.
 */
export const runQuery = (entries: Entry[], query: Query, texts: WeakMap<Song, string>, seed = 0) => {
    const matched = filterEntries(entries, query, texts)
    return query.random ? shuffle(matched.sort(compareFor('title')), seed) : matched.sort(compareFor(query.sort))
}

export const paginate = <T>(items: T[], page: number, perPage = 20) => ({
    pageCount: Math.ceil(items.length / perPage),
    items: items.slice(page * perPage, (page + 1) * perPage),
})

/** What a replay's level search matches: the song's title, romanized title and aliases, and the level's name. */
export const levelText = ({ song, chart }: Entry) =>
    normalizeText([song.title, song.romanizedTitle, ...(song.communityNames ?? []), chart.name].filter(Boolean).join(' '))
