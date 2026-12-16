// What every screen of the app shares: the catalog view (rebuilt by `reload` and by edits), the item and section
// helpers, sign-in, permissions and the admin's tools. `createApp` builds it once and hands it to each screen.
import {
    type LevelItemModel,
    type PlaylistItemModel,
    type RawServerFormValue,
    type ServerItemLeaderboardModel,
    Sonolus,
} from '@sonolus/express'

import { validateCatalog } from '../catalog/load.js'
import { type Playlist, groupPlaylists } from '../catalog/playlists.js'
import { createRelations } from '../catalog/related.js'
import type { Catalog, Chart, Song } from '../catalog/schema.js'
import {
    type Entry,
    type Query,
    type StaffOnly,
    problemEntries,
    runQuery,
    visibleSongs,
    toEntries,
    withLevelOverrides,
    staffOnlyEntries,
} from '../catalog/search.js'
import { ADMIN_UPLOAD_BYTES, createEdits } from '../admin/edit.js'
import { ADMIN_ACTIONS, LEVEL_ACTIONS, type SonolusAdminDeps, allowed, staffTags } from '../admin/sonolus.js'
import { type Permission, can, rolesOf } from '../admin/permissions.js'
import { oncePerRequest } from './requestSessions.js'
import type { SessionStore, SessionUser } from '../admin/sessions.js'
import type { Database } from '../db/database.js'
import type { LevelOverride, SongOverrides } from '../db/overrides.js'
import type { UploadTools } from '../files/uploads.js'
import type { Post } from '../db/posts.js'
import type { Activity, ActivityEvent } from '../admin/activity.js'
import { STATUS_ACTIONS, type Status } from '../admin/status.js'
import { databaseEngineItem } from 'sonolus-minimai-engine'
import { installItems } from './engine.js'
import { bestsOnCurrentBoards } from '../db/results.js'
import { type ResultMode } from '../results/results.js'
import { type Config, DEFAULT_ENGINE, type ShareConfig } from '../config.js'
import type { Builders } from '../files/builders.js'
import { buildKeyIndex } from '../files/keys.js'
import { BACKGROUND_CONSTANTS } from '../files/background.js'
import { ResourceIndex, createFiles } from '../files/route.js'
import type { Publisher } from '../files/publish.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { type Searches, createSearches, toQuery } from './forms.js'
import { type Bests, type ItemDeps, backgroundName, toLevelModel, toPlaylistModel } from './levelItem.js'
import { newVersions } from '../scoring/rating.js'
import { createRatings } from './ratings.js'
import { POST_ACTIONS, POST_CREATES, POST_SEARCHES } from './posts.js'
import { REPLAY_ACTIONS, REPLAY_SEARCHES, USER_ACTIONS, USER_SEARCHES } from './users.js'
import type { Retention } from '../db/retention.js'

/** What a section's link fills into the search form. */
export type SearchOptions = RawServerFormValue<'search', Searches['search']>['rawOptions']
/** Where a section links: the search form with these options, or the Newest form. */
export type SectionLink =
    | { type: 'search'; rawOptions: SearchOptions }
    | { type: 'newest'; rawOptions: Record<string, never> }
    | { type: 'oldest'; rawOptions: Record<string, never> }

export type AppDeps = {
    config: Pick<Config, 'address' | 'packDir'> & Partial<Pick<Config, 'coverCdns' | 'engine'>>
    catalog: Catalog
    store: ObjectStore
    builders: Builders
    resources?: ResourceIndex
    /** Copies served files to the bucket (R2), and redirects to them there. */
    publisher?: Publisher
    onBuildError?: (error: unknown) => void
    /** Called for each response with a 4xx or 5xx status. */
    onErrorResponse?: (line: string) => void
    /**
     * What browsers get at `/` and `/<type>/...`: our build of sonolus-server-web (which calls the API under
     * `/sonolus/`), or a redirect to open.sonolus.com. Mounted last: the web UI answers any other path (as a 404).
     */
    share?: ShareConfig
    /** Seeds random order. Defaults to a new seed per request: every request is a fresh shuffle (pages are independent draws). */
    shuffleSeed?: () => number
    /** Sonolus sign-in; also given by `admin`. Without either the server has no sign-in. */
    sessions?: SessionStore
    /** The admin post (its sessions also turn on sign-in), and hiding songs from a level (with results' database). */
    admin?: SonolusAdminDeps
    /** The songs an admin hid (from the database): none of their levels are served. */
    hiddenSongs?: Iterable<string>
    /** The posts at startup (`loadPosts`); posts need the results' database. */
    posts?: Post[]
    /** The activity log: every admin's and moderator's action writes a row. */
    activity?: Activity
    /** The server's status and health: the status post, and /healthz. */
    status?: Status
    /** The files admins put in place of Drive's, by song (from the database). */
    songOverrides?: Map<string, SongOverrides>
    /** The level data admins put in place of Drive's, by level name, with its notes (from the database). */
    levelOverrides?: Map<string, LevelOverride>
    /** What processes an admin's uploaded music, cover or preview. */
    uploadTools?: UploadTools
    /** Submitting results (replays), validated and kept in the database; needs sign-in. */
    results?: { db: Database; mode: ResultMode; retention?: Retention; log?: (line: string) => void }
}

/** The result screen's submit button: it shows only when a submit form exists. */
export const RESULT_SUBMITS = { replay: { title: '#SUBMIT', requireConfirmation: false, options: {} } }

/** Block anything beside the base /. No AI training */
export const ROBOTS_TXT = ['User-agent: *', 'Content-Signal: search=yes, ai-train=no', 'Allow: /$', 'Disallow: /', ''].join('\n')
/** How many replays each section of the replay screen shows, and a replay list page. */
export const RECENT_REPLAYS = 5
export const REPLAYS_PER_PAGE = 20

/** The pack's skin, effect and particle that levels use, when the pack has them; the background stays the engine's. */
export const DEFAULT_PACK_ITEM = 'minimai-default'
export const USE_TYPES = ['skin', 'effect', 'particle'] as const

/** A level's leaderboards on its details. */
export type LeaderboardsFor = (entry: Entry, session: string | undefined) => Promise<ServerItemLeaderboardModel[]>

export const createContext = (deps: AppDeps) => {
    const { config } = deps
    const resources = deps.resources ?? new ResourceIndex()
    const hidden = new Set(deps.hiddenSongs ?? [])
    const overrides = deps.songOverrides ?? new Map<string, SongOverrides>()
    const levelOverrides = deps.levelOverrides ?? new Map<string, LevelOverride>()
    const searches = createSearches(deps.catalog)
    const levelForms = ({ hidden: _hidden, ...forms }: Searches) => forms
    const playlistForms = ({ problems: _problems, ...forms }: Searches) => forms
    const seed = deps.shuffleSeed ?? (() => Math.floor(Math.random() * 2 ** 32))
    const sonolus = new Sonolus({
        address: config.address,
        fallbackLocale: 'en',
        level: { searches: levelForms(searches), actions: LEVEL_ACTIONS },
        playlist: { searches: playlistForms(searches) },
        post: { creates: POST_CREATES, searches: POST_SEARCHES, actions: { ...ADMIN_ACTIONS, ...POST_ACTIONS, ...STATUS_ACTIONS } },
        replay: { searches: REPLAY_SEARCHES, actions: REPLAY_ACTIONS },
        // Its types leave out `user`, though sonolus-express reads it as it does the other groups.
        ...({ user: { searches: USER_SEARCHES, actions: USER_ACTIONS } } as {}),
        levelResult: { submits: deps.results ? RESULT_SUBMITS : {} },
        // Up to an admin's four files (level data, music, cover, preview); a result's two replay files are held to
        // MAX_REPLAY_FILE_BYTES by its own upload handler.
        upload: { options: { limits: { fileSize: ADMIN_UPLOAD_BYTES, files: 4 } }, maxCount: 4 },
    })
    installItems(sonolus, config.packDir, config.engine ?? DEFAULT_ENGINE)
    sonolus.title = 'Minimai Server'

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
                resources,
                constants: BACKGROUND_CONSTANTS,
                publisher: deps.publisher,
                onError: (error) => deps.onBuildError?.(error),
            }),
        }
    }
    let view = viewOf(deps.catalog)
    /** The versions whose levels are new for the rating, from the catalog served. */
    const servedNewVersions = () => newVersions(view.catalog.versions ?? [], view.currentVersion)
    /** Players' stored ratings, recomputed after what changes them (none without a database). */
    const ratings = deps.results
        ? createRatings({ db: deps.results.db, levels: () => view.byName, newVersions: servedNewVersions })
        : undefined
    // At start: the catalog may have changed while the server was down.
    ratings?.recompute()
    /** Builds the view again from the catalog served (after hiding a song or replacing level data), and the ratings with it. */
    const rebuildView = () => {
        view = viewOf(view.catalog)
        ratings?.recompute()
    }

    /** Serves a new catalog from the next request on; an invalid one is refused and the old one kept. */
    const reload = (catalog: Catalog) => {
        const errors = validateCatalog(catalog)
        if (errors.length > 0) throw new Error(`catalog refused: ${errors.slice(0, 5).join('; ')}`)
        view = viewOf(catalog)
        ratings?.recompute()
        const forms = createSearches(catalog)
        sonolus.level.searches = levelForms(forms)
        sonolus.playlist.searches = playlistForms(forms)
    }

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
        bucketUrl: deps.publisher && ((object) => deps.publisher!.urlOf(object)),
        overrides: (song) => overrides.get(song.songKey),
        levelData: (chart) => levelOverrides.get(chart.name)?.dataKey,
        warm: (kind, key) => view.files.warm(kind, key),
        coverCdns: config.coverCdns,
    }
    const levelModel = (entry: Entry, bests?: Bests) => toLevelModel(entry, itemDeps, bests)
    const playlistModel = (playlist: Playlist, bests?: Bests) => toPlaylistModel(playlist, itemDeps, bests)
    /** The playlists of songs, once each, in the order of their first song. */
    const playlistsOf = (songs: Song[]) => [...new Set(songs.map((song) => view.playlistOf.get(song)!))]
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
    /** The newest releases of the versions the rating counts new (no utage, each song once at its hardest chart). */
    const newest = (count?: number) => {
        const newSet = servedNewVersions()
        return view.relations.releases((version) => newSet.has(version ?? ''), count)
    }
    /** The same of the other versions. */
    const oldest = (count?: number) => {
        const newSet = servedNewVersions()
        return view.relations.releases((version) => !newSet.has(version ?? ''), count)
    }
    /** The levels a list shows: the Newest form's, else the search form's matches. */
    const listed = (search: { type: string; options: unknown }) =>
        search.type === 'newest' ? newest(Infinity) : search.type === 'oldest' ? oldest(Infinity) : find(toQuery(search))
    const songOf = (entry: Entry) => entry.song
    const searchFor = (rawOptions: SearchOptions | undefined): SectionLink | undefined =>
        rawOptions ? { type: 'search', rawOptions } : undefined
    /** Text options take at most 100 characters. */
    const textOption = (name: 'artist' | 'designer', value: string | undefined): SearchOptions | undefined =>
        value && value.length <= 100 ? { [name]: value } : undefined
    /** Songs in the order of their first matching level, so a level sort ranks a song by its best match. */
    const find = (query: Query) => runQuery(view.entries, query, view.texts, seed())
    const songsOf = (matched: Entry[]) => [...new Set(matched.map((e) => e.song))]

    // Both answer `user` once per session within a request (see requestSessions.ts).
    const admin = deps.admin && { ...deps.admin, sessions: oncePerRequest(deps.admin.sessions) }
    const sessions = deps.sessions ? oncePerRequest(deps.sessions) : admin?.sessions
    const adminIds: ReadonlySet<string> = admin?.adminIds ?? new Set()
    /** Writes an action to the activity log (nothing without one). */
    const record = (e: ActivityEvent) => void deps.activity?.write(e)
    /** Whether a signed-in player may do this; nobody signed out may. */
    const may = (user: SessionUser | undefined, permission: Permission) => !!user && can(rolesOf(user, adminIds), permission)
    const db = deps.results?.db
    /** The signed-in player's bests, for the tag in front of each level they have played (none signed out). */
    const bestsFor = async (session: string | undefined): Promise<Bests | undefined> => {
        if (!db || !sessions || !session) return undefined
        const user = await sessions.user(session)
        return user ? bestsOnCurrentBoards(db, user.id) : undefined
    }

    /** Whether a request is an admin's: they also get the Hidden search, the levels it finds, and hide/show. */
    const isAdminRequest = async (session: string | undefined) => !!(admin && (await allowed(admin, session, 'songs.edit')))
    /** Whether the viewer may use the #MISCELLANEOUS and Hidden searches and open what they list (to look, not act). */
    const seesProblems = async (session: string | undefined) => !!(admin && (await allowed(admin, session, 'songs.problem.search')))
    /** Hiding a song and replacing its files are kept in the database, so they need one, and an admin. */
    const canHide = !!(admin && db)
    const edits =
        admin && db
            ? createEdits({
                  db,
                  store: deps.store,
                  tools: deps.uploadTools ?? {},
                  resources,
                  overrides,
                  levelOverrides,
                  levelsChanged: rebuildView,
                  publisher: deps.publisher,
                  log: admin.log ?? (() => undefined),
                  record,
              })
            : undefined
    /** The level an Edit is made on, with Drive's notes to go back to. */
    const editLevel = (name: string) => {
        const drive = view.sourceCharts.get(name)
        return { name, driveNotesHash: drive && !drive.unbuildable ? (drive.notesHash ?? null) : null }
    }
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
        hidden: songs.some((song) => hidden.has(song.songKey)),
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
        deps,
        config,
        resources,
        hidden,
        overrides,
        levelOverrides,
        searches,
        levelForms,
        playlistForms,
        seed,
        sonolus,
        viewOf,
        servedNewVersions,
        ratings,
        reload,
        itemDeps,
        levelModel,
        playlistModel,
        playlistsOf,
        linked,
        iconOf,
        levelSection,
        playlistSection,
        RANDOM,
        NEWEST,
        OLDEST,
        newest,
        oldest,
        listed,
        songOf,
        searchFor,
        textOption,
        find,
        songsOf,
        admin,
        sessions,
        adminIds,
        record,
        may,
        db,
        bestsFor,
        isAdminRequest,
        seesProblems,
        canHide,
        edits,
        editLevel,
        levelSearchesFor,
        playlistSearchesFor,
        problemLines,
        staffOnlyOf,
        problemLevelModel,
        staffOnlyPlaylistModel,
        /** The view served now; swapped whole by `reload` and `rebuildView`. Read it through here, never destructured. */
        get view() {
            return view
        },
        rebuildView,
    }
}

export type ServerContext = ReturnType<typeof createContext>
