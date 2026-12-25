// The catalog being served: the view built from it (with admins' level data and hidden songs), swapped whole by a
// reload or a rebuild, and the players' ratings, which read the view. The view is only ever read through `current()`.
import { validateCatalog } from '../../catalog/load.js'
import { type RandomCursor, readCursor } from '../../catalog/randomCursor.js'
import { groupPlaylists } from '../../catalog/playlists.js'
import { createRelations } from '../../catalog/related.js'
import type { Catalog, Song } from '../../catalog/schema.js'
import {
    type Entry,
    type Query,
    problemEntries,
    runQuery,
    staffOnlyEntries,
    toEntries,
    visibleSongs,
    withLevelOverrides,
} from '../../catalog/search.js'
import type { Database } from '../../db/database.js'
import type { LevelOverride, SongOverrides } from '../../db/overrides.js'
import { BACKGROUND_CONSTANTS } from '../../files/background.js'
import type { Builders } from '../../files/builders.js'
import { buildKeyIndex } from '../../files/keys.js'
import type { Publisher } from '../../files/publish.js'
import { type ResourceIndex, createFiles } from '../../files/route.js'
import { newVersions as newVersionsOf } from '../../scoring/rating.js'
import type { ObjectStore } from '../../storage/objectStore.js'
import { createSearches, toQuery } from '../forms.js'
import { backgroundName } from '../levelItem.js'
import { createRatings } from '../ratings.js'
import { type SonolusApp, levelForms, playlistForms } from './sonolus.js'

export type CatalogStateDeps = {
    sonolus: SonolusApp
    /** The catalog served at start. */
    catalog: Catalog
    /** The songs an admin hid (from the database): none of their levels are served. */
    hiddenSongs?: Iterable<string>
    /** The files admins put in place of Drive's, by song (from the database). */
    songOverrides?: Map<string, SongOverrides>
    /** The level data admins put in place of Drive's, by level name, with its notes (from the database). */
    levelOverrides?: Map<string, LevelOverride>
    store: ObjectStore
    builders: Builders
    resources: ResourceIndex
    publisher?: Publisher
    onBuildError?: (error: unknown) => void
    /** Seeds random order. Defaults to a new seed per request. */
    shuffleSeed?: () => number
    /** The players' ratings are stored there; none without a database. */
    ratingsDb?: Database
}

export const createCatalogState = (deps: CatalogStateDeps) => {
    const { sonolus } = deps
    const hidden = new Set(deps.hiddenSongs ?? [])
    const overrides = deps.songOverrides ?? new Map<string, SongOverrides>()
    const levelOverrides = deps.levelOverrides ?? new Map<string, LevelOverride>()
    const seed = deps.shuffleSeed ?? (() => Math.floor(Math.random() * 2 ** 32))

    /** Everything that depends on the catalog, swapped whole by `reload`. Built covers' hashes carry over. */
    const viewOf = (catalog: Catalog) => {
        // Admins' level data in place of Drive's, then served once, so that songs and entries share objects (a song
        // with hidden charts is a copy).
        const songs = withLevelOverrides(catalog.songs, levelOverrides)
        const visible = visibleSongs(songs, hidden)
        const entries = toEntries(visible)
        const order = catalog.versions ?? []
        const index = buildKeyIndex(catalog)
        const playlists = groupPlaylists(visible)
        const staffOnly = staffOnlyEntries(songs, hidden)
        const staffOnlyPlaylists = groupPlaylists([...new Set(staffOnly.map((e) => e.song))])
        const staffOnlyByName = new Map(staffOnly.map((e) => [e.chart.name, e]))
        const byName = new Map(entries.map((e) => [e.chart.name, e]))
        return {
            catalog,
            /** Each level's chart as Drive has it, before an admin's data: what reverting the data goes back to. */
            sourceCharts: new Map(catalog.songs.flatMap((s) => s.charts.map((c) => [c.name, c] as const))),
            /** For admins and moderators (the Hidden search): the levels no list shows and why, and their songs' playlists. */
            staffOnly,
            staffOnlyByName,
            /** For admins and moderators (the #MISCELLANEOUS search): those levels, and served ones whose note counts differ. */
            problems: problemEntries(songs, staffOnlyByName, byName),
            staffOnlyPlaylists: staffOnlyPlaylists.playlists,
            staffOnlyPlaylistsByName: staffOnlyPlaylists.byName,
            entries,
            relations: createRelations(entries),
            /** The newest version that has songs here (zetaraku may list one before any of its songs is on Drive). */
            currentVersion: order.findLast((v) => entries.some((e) => e.song.version === v && e.song.type !== 'utage')),
            byName,
            /** Each served song's playlist, and the playlists by name (a group also by each member's key). */
            playlistOf: playlists.bySong,
            playlistsByName: playlists.byName,
            /** Each served song by its background's name (`background-<songKey>`). */
            songsByBackground: new Map(visible.map((s) => [backgroundName(s), s])),
            texts: new WeakMap<Song, string>(),
            /** Each level's texts for the replay search, as found. */
            levelTexts: new WeakMap<Entry, string>(),
            index,
            files: createFiles({
                store: deps.store,
                index,
                builders: deps.builders,
                resources: deps.resources,
                constants: BACKGROUND_CONSTANTS,
                publisher: deps.publisher,
                onError: (error) => deps.onBuildError?.(error),
            }),
        }
    }
    let view = viewOf(deps.catalog)
    /** The versions whose levels are new for the rating, from the catalog served. */
    const newVersions = () => newVersionsOf(view.catalog.versions ?? [], view.currentVersion)
    /** Players' stored ratings, recomputed after what changes them (none without a database). */
    const ratings = deps.ratingsDb ? createRatings({ db: deps.ratingsDb, levels: () => view.byName, newVersions }) : undefined
    // At start: the catalog may have changed while the server was down.
    ratings?.recompute()

    /** Builds the view again from the catalog served (after hiding a song or replacing level data), and the ratings with it. */
    const rebuildView = () => {
        view = viewOf(view.catalog)
        ratings?.recompute()
    }
    /** The newest releases of the versions the rating counts new (no utage, each song once at its hardest chart). */
    const newest = (count?: number) => {
        const newSet = newVersions()
        return view.relations.releases((version) => newSet.has(version ?? ''), count)
    }
    /** The same of the other versions. */
    const oldest = (count?: number) => {
        const newSet = newVersions()
        return view.relations.releases((version) => !newSet.has(version ?? ''), count)
    }
    /** Songs in the order of their first matching level, so a level sort ranks a song by its best match. */
    const find = (query: Query, shuffleSeed = seed()) => runQuery(view.entries, query, view.texts, shuffleSeed)
    /** Whether a list search shuffles: the search form's with Random on. */
    const shuffles = (search: { type: string; options: unknown }) =>
        search.type !== 'newest' && search.type !== 'oldest' && toQuery(search).random

    return {
        /** The view served now. Always read through here: a kept copy goes stale at the next reload. */
        current: () => view,
        /** Serves a new catalog from the next request on; an invalid one is refused and the old one kept. */
        reload: (catalog: Catalog) => {
            const errors = validateCatalog(catalog)
            if (errors.length > 0) throw new Error(`catalog refused: ${errors.slice(0, 5).join('; ')}`)
            view = viewOf(catalog)
            ratings?.recompute()
            const forms = createSearches(catalog)
            sonolus.level.searches = levelForms(forms)
            sonolus.playlist.searches = playlistForms(forms)
        },
        rebuildView,
        /** Hides a song's levels, or shows them again, from the next request on. */
        setHidden: (songKey: string, hide: boolean) => {
            if (hide) hidden.add(songKey)
            else hidden.delete(songKey)
            rebuildView()
        },
        isHidden: (songKey: string) => hidden.has(songKey),
        hiddenCount: () => hidden.size,
        ratings,
        newVersions,
        newest,
        oldest,
        /** The levels a list shows: the Newest or Oldest form's, else the search form's matches. */
        listed: (search: { type: string; options: unknown }, shuffleSeed?: number) =>
            search.type === 'newest' ? newest(Infinity) : search.type === 'oldest' ? oldest(Infinity) : find(toQuery(search), shuffleSeed),
        /**
         * A random search's place, from the cursor the app sends back, or a new shuffle's first page without one (or
         * with one not ours); none for a search that doesn't shuffle.
         */
        randomAt: (search: { type: string; options: unknown }, cursor: string | undefined): RandomCursor | undefined =>
            shuffles(search) ? (readCursor(cursor) ?? { seed: seed(), offset: 0 }) : undefined,
        find,
        seed,
        /** Written by admins' edits, which then rebuild the view (setters for these come later). */
        overrides,
        levelOverrides,
    }
}

export type CatalogState = ReturnType<typeof createCatalogState>
