// What the screens build their items and sections with: level and playlist models (with the signed-in player's bests),
// sections linked to their searches, the search forms a viewer may see, and the staff-only tags and problem lines.
import type { LevelItemModel, PlaylistItemModel, RawServerFormValue } from '@sonolus/express'
import { databaseEngineItem } from 'sonolus-minimai-engine'

import { staffTags } from '../../admin/sonolus.js'
import type { Playlist } from '../../catalog/playlists.js'
import type { Chart, Song } from '../../catalog/schema.js'
import type { Entry, StaffOnly } from '../../catalog/search.js'
import type { Config } from '../../config.js'
import type { Publisher } from '../../files/publish.js'
import type { ResourceIndex } from '../../files/route.js'
import type { Searches } from '../forms.js'
import { type Bests, type ItemDeps, toLevelModel, toPlaylistModel } from '../levelItem.js'
import type { CatalogState } from './catalog.js'
import type { SonolusApp } from './sonolus.js'

/** What a section's link fills into the search form. */
export type SearchOptions = RawServerFormValue<'search', Searches['search']>['rawOptions']
/** Where a section links: the search form with these options, or the Newest form. */
export type SectionLink =
    | { type: 'search'; rawOptions: SearchOptions }
    | { type: 'newest'; rawOptions: Record<string, never> }
    | { type: 'oldest'; rawOptions: Record<string, never> }

/** The pack's skin, effect and particle that levels use, when the pack has them; the background stays the engine's. */
export const DEFAULT_PACK_ITEM = 'minimai-default'
export const USE_TYPES = ['skin', 'effect', 'particle'] as const

export type ItemsDeps = {
    sonolus: SonolusApp
    catalogState: CatalogState
    resources: ResourceIndex
    publisher?: Publisher
    coverCdns?: Config['coverCdns']
}

export const createItems = (deps: ItemsDeps) => {
    const { sonolus, catalogState, resources, publisher } = deps
    const { overrides, levelOverrides } = catalogState
    const itemDeps: ItemDeps = {
        engine: databaseEngineItem.name,
        use: Object.fromEntries(
            USE_TYPES.filter((type) => sonolus[type].items.some((item) => item.name === DEFAULT_PACK_ITEM)).map((type) => [
                type,
                DEFAULT_PACK_ITEM,
            ]),
        ),
        sha1: (kind, key) => resources.sha1(kind, key),
        bucketObject: (kind, key) => resources.bucketObject(kind, key),
        bucketUrl: publisher && ((object) => publisher.urlOf(object)),
        overrides: (song) => overrides.get(song.songKey),
        levelData: (chart) => levelOverrides.get(chart.name)?.dataKey,
        warm: (kind, key) => catalogState.current().files.warm(kind, key),
        coverCdns: deps.coverCdns,
    }
    const levelModel = (entry: Entry, bests?: Bests) => toLevelModel(entry, itemDeps, bests)
    const playlistModel = (playlist: Playlist, bests?: Bests) => toPlaylistModel(playlist, itemDeps, bests)
    /** The playlists of songs, once each, in the order of their first song. */
    const playlistsOf = (songs: Song[]) => [...new Set(songs.map((song) => catalogState.current().playlistOf.get(song)!))]
    // The branches look alike but each narrows `SectionLink` to one member: a section's `search.value` type takes one
    // search form at a time, so a single `{ search: { value: link } }` with the whole union doesn't type-check.
    const linked = (link?: SectionLink) =>
        !link
            ? {}
            : link.type === 'search'
              ? { search: { value: link } }
              : link.type === 'newest'
                ? { search: { value: link } }
                : { search: { value: link } }
    const iconOf = (title: string) => (title === '#RANDOM' ? { icon: 'shuffle' as const } : {})
    /** A level section, linked to the search that lists all of its kind when one is given. */
    const levelSection = (title: string, entries: Entry[], link?: SectionLink, bests?: Bests) => ({
        title,
        ...iconOf(title),
        itemType: 'level' as const,
        items: entries.map((entry) => levelModel(entry, bests)) satisfies LevelItemModel[],
        ...linked(link),
    })
    /** A playlist section of these songs' playlists, linked like a level section. */
    const playlistSection = (title: string, songs: Song[], link?: SectionLink, bests?: Bests) => ({
        title,
        ...iconOf(title),
        itemType: 'playlist' as const,
        items: playlistsOf(songs).map((playlist) => playlistModel(playlist, bests)) satisfies PlaylistItemModel[],
        ...linked(link),
    })
    const RANDOM: SectionLink = { type: 'search', rawOptions: { random: true } }
    const NEWEST: SectionLink = { type: 'newest', rawOptions: {} }
    const OLDEST: SectionLink = { type: 'oldest', rawOptions: {} }
    const songOf = (entry: Entry) => entry.song
    const searchFor = (rawOptions: SearchOptions | undefined): SectionLink | undefined =>
        rawOptions ? { type: 'search', rawOptions } : undefined
    /** Text options take at most 100 characters. */
    const textOption = (name: 'artist' | 'designer', value: string | undefined): SearchOptions | undefined =>
        value && value.length <= 100 ? { [name]: value } : undefined
    const songsOf = (matched: Entry[]) => [...new Set(matched.map((e) => e.song))]

    /** The search forms a request may see: the #MISCELLANEOUS and Hidden searches are for admins and moderators. */
    const levelSearchesFor = (sees: boolean) => (sees ? sonolus.level.searches : { ...sonolus.level.searches, problems: false })
    const playlistSearchesFor = (sees: boolean) => (sees ? sonolus.playlist.searches : { ...sonolus.playlist.searches, hidden: false })
    /** Why a level is listed in the #MISCELLANEOUS search, for those who may see it: its problems, as lines. */
    const problemLines = (chart: Chart) => [
        ...(chart.unbuildable !== undefined ? [`Unbuildable: ${chart.unbuildable}`] : []),
        ...(chart.notesDiff
            ? [
                  `Notes diff: ${Object.entries(chart.notesDiff as Record<string, number>)
                      .map(([type, n]) => `${type} ${n > 0 ? '+' : ''}${n}`)
                      .join(', ')}`,
              ]
            : []),
    ]
    /** Why a staff-only playlist's songs aren't visible: hidden, a level that doesn't build, or both. */
    const staffOnlyOf = (songs: Song[]): StaffOnly => ({
        hidden: songs.some((song) => catalogState.isHidden(song.songKey)),
        unbuildable: songs.some((song) => song.charts.some((chart) => chart.unbuildable !== undefined)),
    })
    const problemLevelModel = (entry: Entry, problems: StaffOnly & { notesDiff: boolean }, bests?: Bests) => {
        const item = levelModel(entry, bests)
        return { ...item, tags: [...staffTags(problems), ...item.tags] }
    }
    const staffOnlyPlaylistModel = (playlist: Playlist, bests?: Bests) => {
        const item = playlistModel(playlist, bests)
        return { ...item, tags: [...staffTags(staffOnlyOf(playlist.songs)), ...item.tags] }
    }
    return {
        itemDeps,
        levelModel,
        playlistModel,
        playlistsOf,
        levelSection,
        playlistSection,
        RANDOM,
        NEWEST,
        OLDEST,
        songOf,
        searchFor,
        textOption,
        songsOf,
        levelSearchesFor,
        playlistSearchesFor,
        problemLines,
        staffOnlyOf,
        problemLevelModel,
        staffOnlyPlaylistModel,
    }
}

export type Items = ReturnType<typeof createItems>
