import {
    type LevelItemModel,
    type PlaylistItemModel,
    type RawServerFormValue,
    type ServerItemLeaderboardModel,
    Sonolus,
    SonolusRedirectShare,
    SonolusSpaShare,
} from '@sonolus/express'
import express from 'express'

import { validateCatalog } from '../catalog/load.js'
import { type Playlist, groupPlaylists } from '../catalog/playlists.js'
import { createRelations } from '../catalog/related.js'
import type { Catalog, Chart, Song } from '../catalog/schema.js'
import {
    type Entry,
    type Query,
    type Withheld,
    levelText,
    normalizeText,
    paginate,
    problemEntries,
    ratingOf,
    runQuery,
    servedSongs,
    toEntries,
    withLevelOverrides,
    withheldEntries,
} from '../catalog/search.js'
import { ADMIN_UPLOAD_BYTES, createEdits, editForm } from '../admin/edit.js'
import {
    ADMIN_ACTIONS,
    ADMIN_POST,
    LEVEL_ACTIONS,
    type SonolusAdminDeps,
    adminPost,
    allowed,
    catalogLines,
    describeMaintenance,
    rollbackForm,
    withheldTags,
} from '../admin/sonolus.js'
import type { MaintenanceJob } from '../admin/maintenance.js'
import { type Permission, can, rolesOf } from '../admin/permissions.js'
import { oncePerRequest, sessionsPerRequest } from './requestSessions.js'
import type { SessionStore, SessionUser } from '../admin/sessions.js'
import type { Database } from '../db/database.js'
import { setSongHidden } from '../db/levels.js'
import type { LevelOverride, SongOverrides } from '../db/overrides.js'
import type { UploadTools } from '../files/uploads.js'
import {
    type Board,
    type BoardRecord,
    archiveBoard,
    archivedBoardsOf,
    boardActions,
    boardById,
    boardRecord,
    boardRecords,
    countBoardRecords,
    openBoardOf,
    recordsAround,
    reopenBoard,
} from '../db/leaderboards.js'
import { deleteReplay, restoreReplay } from '../db/moderation.js'
import { activeBan } from '../db/players.js'
import type { Post } from '../db/posts.js'
import type { Activity, ActivityEvent } from '../admin/activity.js'
import { STATUS_ACTIONS, STATUS_POST, type Status, healthName, statusLines } from '../admin/status.js'
import { databaseEngineItem, totalNotes } from 'sonolus-minimai-engine'
import { installItems } from './engine.js'
import {
    type ListedReplay,
    type ReplayFilter,
    type ReplayOrder,
    bestsOnCurrentBoards,
    countDeletedReplays,
    countRecentReplays,
    deletedReplays,
    recentReplays,
    storedReplay,
    watchableReplay,
    watchableReplayFile,
} from '../db/results.js'
import { levelDataFrom } from '../results/levelData.js'
import { type ResultMode, type ServedLevel, createResults, replayObject } from '../results/results.js'
import { type Config, DEFAULT_ENGINE, type ShareConfig } from '../config.js'
import type { Builders } from '../files/builders.js'
import { buildKeyIndex } from '../files/keys.js'
import { BACKGROUND_CONSTANTS } from '../files/background.js'
import { ResourceIndex, createFiles, redirectTo } from '../files/route.js'
import type { Publisher } from '../files/publish.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { type ReplaySearch, type Searches, createSearches, toProblems, toQuery, toReplaySearch } from './forms.js'
import {
    BACKGROUND_PREFIX,
    type Bests,
    type ItemDeps,
    backgroundName,
    levelDataKey,
    toBackgroundModel,
    toLevelModel,
    toPlaylistModel,
} from './levelItem.js'
import { replayIdOf, toReplayModel } from './replayItem.js'
import { RECORDS_PER_PAGE, TOP_RECORDS, leaderboardsOf, parseBoardName, parseRecordName, toRecordModel } from './leaderboardItem.js'
import { withNote } from './text.js'
import { newVersions } from '../scoring/rating.js'
import { createRatings } from './ratings.js'
import { ratingText } from '../scoring/display.js'
import { POST_ACTIONS, POST_CREATES, POST_SEARCHES, type PostGroup, installPosts } from './posts.js'
import {
    REPLAY_ACTIONS,
    REPLAY_SEARCHES,
    USER_ACTIONS,
    USER_SEARCHES,
    type UserGroup,
    banMessage,
    installUsers,
    reasonOf,
    replayFilterFor,
} from './users.js'
import type { Retention } from '../db/retention.js'

/** What a section's link fills into the search form. */
type SearchOptions = RawServerFormValue<'search', Searches['search']>['rawOptions']
/** Where a section links: the search form with these options, or the Newest form. */
type SectionLink =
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
const RESULT_SUBMITS = { replay: { title: '#SUBMIT', requireConfirmation: false, options: {} } }

/** Block anything beside the base /. No AI training */
export const ROBOTS_TXT = ['User-agent: *', 'Content-Signal: search=yes, ai-train=no', 'Allow: /$', 'Disallow: /', ''].join('\n')
/** How many replays each section of the replay screen shows, and a replay list page. */
const RECENT_REPLAYS = 5
const REPLAYS_PER_PAGE = 20

/** The pack's skin, effect and particle that levels use, when the pack has them; the background stays the engine's. */
export const DEFAULT_PACK_ITEM = 'minimai-default'
const USE_TYPES = ['skin', 'effect', 'particle'] as const

export const createApp = (deps: AppDeps) => {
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
        const served = servedSongs(songs, hidden)
        const entries = toEntries(served)
        const order = catalog.versions ?? []
        const index = buildKeyIndex(catalog)
        const playlists = groupPlaylists(served)
        const withheld = withheldEntries(songs, hidden)
        const withheldPlaylists = groupPlaylists([...new Set(withheld.map((e) => e.song))])
        const withheldByName = new Map(withheld.map((e) => [e.chart.name, e]))
        const byName = new Map(entries.map((e) => [e.chart.name, e]))
        return {
            catalog,
            /** Each level's chart as Drive has it, before an admin's data: what reverting the data goes back to. */
            driveCharts: new Map(catalog.songs.flatMap((s) => s.charts.map((c) => [c.name, c] as const))),
            /** For admins and moderators (the Hidden search): the levels no list shows and why, and their songs' playlists. */
            withheld,
            withheldByName,
            /** For admins and moderators (the #MISCELLANEOUS search): those levels, and served ones whose note counts differ. */
            problems: problemEntries(songs, withheldByName, byName),
            withheldPlaylists: withheldPlaylists.playlists,
            withheldPlaylistsByName: withheldPlaylists.byName,
            entries,
            relations: createRelations(entries),
            /** The newest version that has songs here (zetaraku may list one before any of its songs is on Drive). */
            currentVersion: order.findLast((v) => entries.some((e) => e.song.version === v && e.song.type !== 'utage')),
            byName,
            /** Each served song's playlist, and the playlists by name (a group also by each member's key). */
            playlistOf: playlists.bySong,
            playlistsByName: playlists.byName,
            /** Each served song by its background's name (`background-<songKey>`). */
            songsByBackground: new Map(served.map((s) => [backgroundName(s), s])),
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
        rescObject: (kind, key) => resources.rescObject(kind, key),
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
    // Each kind of link on its own, as the section type takes one search form or the other.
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
        const fresh = servedNewVersions()
        return view.relations.releases((version) => fresh.has(version ?? ''), count)
    }
    /** The same of the other versions. */
    const oldest = (count?: number) => {
        const fresh = servedNewVersions()
        return view.relations.releases((version) => !fresh.has(version ?? ''), count)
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
                  levelsChanged: () => {
                      view = viewOf(view.catalog)
                      ratings?.recompute()
                  },
                  publisher: deps.publisher,
                  log: admin.log ?? (() => undefined),
                  record,
              })
            : undefined
    /** The level an Edit is made on, with Drive's notes to go back to. */
    const editLevel = (name: string) => {
        const drive = view.driveCharts.get(name)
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
    /** Why a withheld playlist's songs aren't served: hidden, a level that doesn't build, or both. */
    const withheldOf = (songs: Song[]): Withheld => ({
        hidden: songs.some((song) => hidden.has(song.songKey)),
        unbuildable: songs.some((song) => song.charts.some((chart) => chart.unbuildable !== undefined)),
    })
    const problemLevelModel = (entry: Entry, problems: Withheld & { notesDiff: boolean }, bests?: Bests) => {
        const item = levelModel(entry, bests)
        return { ...item, tags: [...withheldTags(problems), ...item.tags] }
    }
    const withheldPlaylistModel = (playlist: Playlist, bests?: Bests) => {
        const item = playlistModel(playlist, bests)
        return { ...item, tags: [...withheldTags(withheldOf(playlist.songs)), ...item.tags] }
    }

    sonolus.level.infoHandler = async ({ session }) => {
        const bests = await bestsFor(session)
        return {
            searches: levelSearchesFor(await seesProblems(session)),
            sections: [
                levelSection('#RANDOM', view.relations.randomSongs(seed()), RANDOM, bests),
                levelSection('#NEWEST', newest(), NEWEST, bests),
                levelSection('#OLDEST', oldest(), OLDEST, bests),
            ].filter((section) => section.items.length > 0),
            banner: sonolus.banner,
        }
    }

    sonolus.level.listHandler = async ({ search, page, session }) => {
        const sees = await seesProblems(session)
        const bests = await bestsFor(session)
        const forms = levelSearchesFor(sees)
        if (search.type === 'problems') {
            // Anyone can ask for it by hand; only admins and moderators get anything.
            const kinds = toProblems(search.options)
            const found = sees ? view.problems.filter((entry) => kinds.some((kind) => entry.problems[kind])) : []
            const { pageCount, items } = paginate(found, page)
            return { searches: forms, pageCount, items: items.map((entry) => problemLevelModel(entry, entry.problems, bests)) }
        }
        const { pageCount, items } = paginate(listed(search), page)
        return { searches: forms, pageCount, items: items.map((entry) => levelModel(entry, bests)) }
    }

    /** A level's leaderboards on its details; none without results (set below). */
    let leaderboardsFor = async (_entry: Entry, _session: string | undefined): Promise<ServerItemLeaderboardModel[]> => []

    sonolus.level.detailsHandler = async ({ itemName, session }) => {
        const asAdmin = await isAdminRequest(session)
        const sees = await seesProblems(session)
        const served = view.byName.get(itemName)
        // A hidden or unbuildable level opens for admins (to show it again or fix it) and moderators (to look).
        const withheld = served ? undefined : sees ? view.withheldByName.get(itemName) : undefined
        const entry = served ?? withheld
        if (!entry) return 404
        const bests = await bestsFor(session)
        const problems = {
            hidden: withheld?.withheld.hidden ?? false,
            unbuildable: withheld?.withheld.unbuildable ?? false,
            notesDiff: entry.chart.notesDiff !== undefined,
        }
        const item = sees ? problemLevelModel(entry, problems, bests) : levelModel(entry, bests)
        // The level's description is a plain string (`levelDescription`); the reasons go in front of it.
        const why = sees ? problemLines(entry.chart) : []
        const description = why.length
            ? [...why, typeof item.description === 'string' ? item.description : ''].filter(Boolean).join('\n')
            : item.description
        const { songKey } = entry.song
        const current = {
            ...overrides.get(songKey),
            ...(levelOverrides.has(itemName) ? { data: levelOverrides.get(itemName)!.dataKey } : {}),
        }
        const viewer = sessions && session ? await sessions.user(session) : undefined
        const boards = served && db && may(viewer, 'boards.archive') ? await boardActions(db, itemName) : {}
        const actions = {
            ...(asAdmin && canHide ? { ...(hidden.has(songKey) ? { show: true } : { hide: true }), edit: editForm(current) } : {}),
            ...(served && admin && may(viewer, 'catalog') ? { reingest: true } : {}),
            ...(boards.archive ? { archiveBoard: true } : {}),
            ...(boards.reopen ? { reopenBoard: true } : {}),
        }
        if (withheld) return { item, description, actions, hasCommunity: false, leaderboards: [], sections: [] }
        const related = view.relations.related(entry, seed())
        const designer = entry.chart.designer
        return {
            item,
            description,
            actions,
            hasCommunity: false,
            leaderboards: await leaderboardsFor(entry, session),
            sections: [
                levelSection('#OTHER_DIFFICULTIES', related.otherDifficulties, undefined, bests),
                levelSection('#OTHER_VERSIONS', related.otherVersions, undefined, bests),
                levelSection('#SAME_ARTISTS', related.sameArtist, searchFor(textOption('artist', entry.song.artist)), bests),
                levelSection('#SAME_AUTHOR', related.sameDesigner, searchFor(textOption('designer', designer)), bests),
                levelSection('#RANDOM', related.random, RANDOM, bests),
            ].filter((section) => section.items.length > 0),
        }
    }

    // Hide or show a level's song, edit it, or archive or reopen its board. Anyone can call the route, so the
    // permission is checked here again.
    sonolus.level.submitActionHandler = async ({ session, itemName, value }) => {
        if (value.type === 'reingest') {
            const user = sessions && session ? await sessions.user(session) : undefined
            if (!user) return 401
            const entry = view.byName.get(itemName)
            if (!admin || !entry || !may(user, 'catalog')) return 404
            const { folderId, songKey } = entry.song
            return admin.maintenance.start(`admin ${user.handle}`, user, { kind: 'reingest', folderId, songKey })
                ? { key: '', hashes: [], shouldUpdateItem: true }
                : 400
        }
        if (value.type === 'archiveBoard' || value.type === 'reopenBoard') {
            const user = sessions && session ? await sessions.user(session) : undefined
            if (!user) return 401
            if (!db || !may(user, 'boards.archive') || !view.byName.has(itemName)) return 404
            const archiving = value.type === 'archiveBoard'
            const reason = archiving ? reasonOf(value.options.reason) : undefined
            const board = archiving
                ? await archiveBoard(db, { levelName: itemName, by: user.id, ...(reason ? { reason } : {}) })
                : await reopenBoard(db, itemName)
            if (board === undefined) return 400
            const line = `${user.name}#${user.handle} ${archiving ? 'archived' : 'reopened'} board ${board} of ${itemName}${reason ? `: ${reason}` : ''}`
            admin?.log?.(line)
            record({
                actor: user,
                kind: archiving ? 'board.archive' : 'board.reopen',
                target: itemName,
                title: line,
                detail: { board, ...(reason ? { reason } : {}) },
            })
            ratings?.recompute()
            return { key: '', hashes: [], shouldUpdateItem: true }
        }
        const entry = view.byName.get(itemName) ?? view.withheldByName.get(itemName)
        if (!admin || !db || !entry) return 404
        if (!(await admin.sessions.user(session))) return 401
        const user = await allowed(admin, session, 'songs.edit')
        if (!user) return 404
        if (value.type === 'edit') return edits!.submit(entry.song, editLevel(itemName), user, value.rawOptions)
        if (value.type !== 'hide' && value.type !== 'show') return 400
        const hide = value.type === 'hide'
        const { songKey } = entry.song
        if (!(await setSongHidden(db, songKey, hide))) return 400
        if (hide) hidden.add(songKey)
        else hidden.delete(songKey)
        view = viewOf(view.catalog)
        ratings?.recompute()
        const line = `${user.name}#${user.handle} ${hide ? 'hid' : 'showed'} ${songKey}`
        admin.log?.(line)
        record({ actor: user, kind: hide ? 'song.hide' : 'song.show', target: songKey, title: line })
        return { key: '', hashes: [], shouldUpdateItem: true }
    }
    // The files of an Edit: only the admin who submitted it may upload them.
    const editingAdmin = async (session: string | undefined, itemName: string) => {
        if (!admin || !edits || !(view.byName.has(itemName) || view.withheldByName.has(itemName))) return 404
        if (!(await admin.sessions.user(session))) return 401
        return (await allowed(admin, session, 'songs.edit')) ?? 404
    }
    sonolus.level.preUploadActionHandler = async ({ session, itemName, key }) => {
        const user = await editingAdmin(session, itemName)
        if (typeof user === 'number') return user
        return edits!.preUpload(key, user) ? true : 400
    }
    sonolus.level.uploadActionHandler = async ({ session, itemName, key, files }) => {
        const user = await editingAdmin(session, itemName)
        if (typeof user === 'number') return user
        return edits!.upload(key, user, files)
    }

    sonolus.playlist.infoHandler = async ({ session }) => {
        const bests = await bestsFor(session)
        return {
            searches: playlistSearchesFor(await seesProblems(session)),
            sections: [
                playlistSection('#RANDOM', view.relations.randomSongs(seed()).map(songOf), RANDOM, bests),
                playlistSection('#NEWEST', newest().map(songOf), NEWEST, bests),
                playlistSection('#OLDEST', oldest().map(songOf), OLDEST, bests),
            ].filter((section) => section.items.length > 0),
            banner: sonolus.banner,
        }
    }

    sonolus.playlist.listHandler = async ({ search, page, session }) => {
        const sees = await seesProblems(session)
        const bests = await bestsFor(session)
        const forms = playlistSearchesFor(sees)
        if (search.type === 'hidden') {
            const { pageCount, items } = paginate(sees ? view.withheldPlaylists : [], page)
            return { searches: forms, pageCount, items: items.map((playlist) => withheldPlaylistModel(playlist, bests)) }
        }
        const { pageCount, items } = paginate(playlistsOf(songsOf(listed(search))), page)
        return { searches: forms, pageCount, items: items.map((playlist) => playlistModel(playlist, bests)) }
    }

    sonolus.playlist.detailsHandler = async ({ itemName, session }) => {
        const served = view.playlistsByName.get(itemName)
        const withheld = served ? undefined : (await seesProblems(session)) ? view.withheldPlaylistsByName.get(itemName) : undefined
        const playlist = served ?? withheld
        if (!playlist) return 404
        const bests = await bestsFor(session)
        if (withheld) {
            const item = withheldPlaylistModel(withheld, bests)
            return { item, description: item.description, actions: {}, hasCommunity: false, leaderboards: [], sections: [] }
        }
        const item = playlistModel(playlist, bests)
        const others = view.relations
            .randomSongs(seed(), playlist.songs[0])
            .map(songOf)
            .filter((song) => !playlist.songs.includes(song))
        return {
            item,
            description: item.description,
            actions: sonolus.playlist.actions,
            hasCommunity: false,
            leaderboards: [],
            sections: [playlistSection('#RANDOM', others, RANDOM, bests)],
        }
    }

    // A song's background is carried inside its levels, and answers here once built; the list keeps the pack's.
    const packBackground = sonolus.background.detailsHandler
    sonolus.background.detailsHandler = async (ctx) => {
        if (!ctx.itemName.startsWith(BACKGROUND_PREFIX)) return packBackground(ctx)
        const song = view.songsByBackground.get(ctx.itemName)
        const item = song && toBackgroundModel(song, itemDeps)
        if (!item) return 404
        return { item, actions: sonolus.background.actions, hasCommunity: false, leaderboards: [], sections: [] }
    }

    /** The status post: the report as its description, its health as its tag; Check now for `status.run`. */
    const statusPost = (status: Status) => ({
        name: STATUS_POST,
        allowed: (user: SessionUser) => may(user, 'status.read'),
        item: () => {
            const r = status.current()
            return {
                name: STATUS_POST,
                version: 1 as const,
                title: '#STATUS',
                time: r?.checkedAt ?? Date.now(),
                author: '#SERVER',
                tags: r ? [{ title: healthName(r.state) }] : [],
            }
        },
        details: async (user: SessionUser) => ({
            description: statusLines(await status.report()).join('\n'),
            actions: may(user, 'status.run') ? { refresh: true } : {},
        }),
        submit: async (user: SessionUser, value: { type: string }) => {
            if (!may(user, 'status.run')) return 404
            if (value.type !== 'refresh') return 400
            await status.report({ fresh: true })
            return undefined
        },
    })

    /** Whether a catalog is staged, as the server post last found: its tag. */
    let stagedNow = false

    // Posts: announcements for everyone (with a database), and the server post for admins.
    const postsScreen = installPosts(sonolus.post as unknown as PostGroup, {
        ...(db ? { db } : {}),
        ...(sessions ? { sessions } : {}),
        may,
        posts: deps.posts ?? [],
        banner: sonolus.banner,
        record,
        ...(admin
            ? {
                  log: admin.log,
                  specials: [
                      ...(deps.status ? [statusPost(deps.status)] : []),
                      {
                          name: ADMIN_POST,
                          item: () => adminPost(admin.maintenance, Date.now(), stagedNow),
                          allowed: (user: SessionUser) => may(user, 'catalog'),
                          details: async () => {
                              const [staged, applied] = admin.catalog
                                  ? await Promise.all([admin.catalog.staged(), admin.catalog.applied()])
                                  : [undefined, []]
                              stagedNow = staged !== undefined
                              return {
                                  description: `${describeMaintenance(admin.maintenance.status())}${admin.catalog ? `\n\n${catalogLines(staged, applied).join('\n')}` : ''}`,
                                  actions: {
                                      run: true,
                                      ...(staged ? { applyStaged: true, discardStaged: true } : {}),
                                      ...(applied.length ? { rollback: rollbackForm(applied) } : {}),
                                      reload: true,
                                  },
                              }
                          },
                          submit: async (user: SessionUser, value: { type: string; options: Record<string, unknown> }) => {
                              const start = (job: MaintenanceJob) =>
                                  admin.maintenance.start(`admin ${user.handle}`, user, job) ? undefined : 400
                              if (value.type === 'run')
                                  return start(value.options.mode === 'apply' ? { kind: 'update', apply: 'always' } : { kind: 'build' })
                              if (value.type === 'applyStaged') return start({ kind: 'applyStaged' })
                              if (value.type === 'rollback') {
                                  const runId = typeof value.options.runId === 'string' ? value.options.runId : ''
                                  return runId ? start({ kind: 'rollback', runId }) : 400
                              }
                              if (value.type === 'discardStaged') {
                                  if (!admin.catalog || !(await admin.catalog.staged())) return 400
                                  await admin.catalog.discard()
                                  stagedNow = false
                                  const reason = reasonOf(value.options.reason)
                                  const line = `${user.name}#${user.handle} discarded the staged catalog${reason ? `: ${reason}` : ''}`
                                  admin.log?.(line)
                                  record({ actor: user, kind: 'catalog.discard', title: line, ...(reason ? { detail: { reason } } : {}) })
                                  return undefined
                              }
                              if (
                                  value.type !== 'reload' ||
                                  !(await admin.reloadCatalog().then(
                                      () => true,
                                      () => false,
                                  ))
                              )
                                  return 400
                              return undefined
                          },
                      },
                  ],
              }
            : {}),
    })

    const packTypes = (['skin', 'background', 'effect', 'particle', 'engine'] as const).filter((type) => sonolus[type].items.length > 0)
    sonolus.serverInfoHandler = async ({ session }) => ({
        title: sonolus.title,
        description: sonolus.description,
        buttons: [
            ...(sessions ? [{ type: 'authentication' as const }] : []),
            ...[postsScreen.button(session && sessions ? await sessions.user(session) : undefined)].filter((b) => b !== undefined),
            { type: 'playlist' },
            { type: 'level' },
            { type: 'replay' },
            ...packTypes.map((type) => ({ type })),
            ...(deps.results ? [{ type: 'user' as const, title: '#USER', icon: 'player' as const }] : []),
            ...(admin && (await allowed(admin, session, 'catalog'))
                ? [{ type: 'post' as const, title: '#SERVER', icon: 'customServer' as const, itemName: ADMIN_POST }]
                : []),
            ...[postsScreen.logButton(session && sessions ? await sessions.user(session) : undefined)].filter((b) => b !== undefined),
            { type: 'configuration' },
        ],
        configuration: { options: sonolus.configuration.options },
        banner: sonolus.banner,
    })

    // Sign-in; a banned player is refused, told why and until when.
    if (sessions)
        sonolus.authenticateHandler = async ({ userProfile }) => {
            const ban = db && (await activeBan(db, userProfile.id))
            return ban ? [401, banMessage(ban)] : sessions.create(userProfile)
        }

    if (deps.results) {
        if (!sessions) throw new Error('submitting results needs sign-in: pass sessions')
        const levelData = levelDataFrom(deps.store, () => view.index, deps.builders)
        const servedLevel = (levelName: string): ServedLevel | undefined => {
            const entry = view.byName.get(levelName)
            return entry?.chart.notesHash
                ? { dataKey: levelDataKey(entry.song, entry.chart, itemDeps), notesHash: entry.chart.notesHash }
                : undefined
        }
        // Each board's top records on level details, kept until a record on the board changes.
        const topRecords = new Map<number, BoardRecord[]>()
        const results = createResults({
            ...deps.results,
            store: deps.store,
            bucket: deps.publisher?.bucket,
            publish: deps.publisher && ((kind, key) => deps.publisher!.publish(kind, key)),
            sessions,
            levelData,
            servedLevel,
            onBestRaised: (id, playerId) => {
                topRecords.delete(id)
                ratings?.recompute([playerId])
            },
        })
        sonolus.levelResult.submitHandler = ({ session, replay }) => results.submit({ session, replay })
        sonolus.levelResult.preUploadHandler = ({ session, key }) => results.preUpload({ session, key })
        sonolus.levelResult.uploadHandler = ({ session, key, files }) => results.upload({ session, key, files })

        // Replays: the signed-in player's newest, then everyone's newest accepted, of a level still served. Each plays
        // back on the level data it was played on, an archived board's replay too.
        const resultsDb = deps.results.db
        const replayModels = (replays: ListedReplay[], bests: Bests | undefined) =>
            replays.flatMap((r) => {
                const entry = view.byName.get(r.levelName)
                return entry ? [toReplayModel(r, entry, itemDeps, bests)] : []
            })
        /** The replay list's searches: Deleted only for moderators (not `player`: a profile opens it). */
        const replaySearches = (user: SessionUser | undefined) => ({
            advanced: true,
            ...(may(user, 'replays.moderate') ? { deleted: true } : {}),
        })
        sonolus.replay.infoHandler = async ({ session }) => {
            const user = session ? await sessions.user(session) : undefined
            const bests = await bestsFor(session)
            const yours = user ? replayModels(await recentReplays(resultsDb, { playerId: user.id, limit: RECENT_REPLAYS }), bests) : []
            const everyone = replayModels(await recentReplays(resultsDb, { limit: RECENT_REPLAYS }), bests)
            return {
                searches: replaySearches(user),
                // Yours only when signed in with replays of your own; everyone's always.
                sections: [
                    ...(yours.length > 0 ? [{ title: withNote('#NEWEST', '#USER'), itemType: 'replay' as const, items: yours }] : []),
                    { title: '#NEWEST', itemType: 'replay' as const, items: everyone },
                ],
                banner: sonolus.banner,
            }
        }
        /** The served levels whose texts hold `text` (case ignored), by name. */
        const levelsMatching = (text: string) => {
            const wanted = normalizeText(text)
            return view.entries.flatMap((entry) => {
                let t = view.levelTexts.get(entry)
                if (t === undefined) view.levelTexts.set(entry, (t = levelText(entry)))
                return t.includes(wanted) ? [entry.chart.name] : []
            })
        }
        /** A keyword or Advanced search as a filter on everyone's accepted replays, and its order. */
        const searchFilter = (q: ReplaySearch): ReplayFilter & ReplayOrder => ({
            words: q.keywords
                .split(/\s+/)
                .filter(Boolean)
                .map((text) => ({ text, levels: levelsMatching(text) })),
            ...(q.level ? { levels: levelsMatching(q.level) } : {}),
            ...(q.author ? { author: q.author } : {}),
            sort: q.sort,
            ...(q.sort.startsWith('rating') ? { ratings: new Map(view.entries.map((e) => [e.chart.name, ratingOf(e.chart)])) } : {}),
        })
        // Everyone's accepted replays, found by a search, or one player's (from their profile); for moderators, the deleted ones.
        sonolus.replay.listHandler = async ({ session, search, page }) => {
            const user = session ? await sessions.user(session) : undefined
            const forms = replaySearches(user)
            const offset = page * REPLAYS_PER_PAGE
            if (search.type === 'deleted') {
                if (!may(user, 'replays.moderate')) return { searches: forms, pageCount: 1, items: [] }
                const raw = search.options.author
                const author = (typeof raw === 'string' ? raw.trim() : '') || undefined
                const pageCount = Math.max(1, Math.ceil((await countDeletedReplays(resultsDb, author)) / REPLAYS_PER_PAGE))
                const items = replayModels(
                    await deletedReplays(resultsDb, { limit: REPLAYS_PER_PAGE, offset, author }),
                    await bestsFor(session),
                )
                return { searches: forms, pageCount, items }
            }
            const playerId = search.type === 'player' ? search.options.player : undefined
            const query = toReplaySearch(search)
            const filter = playerId
                ? { ...replayFilterFor(playerId, user?.id), withBanned: may(user, 'players.ban') }
                : query
                  ? searchFilter(query)
                  : {}
            const pageCount = Math.max(1, Math.ceil((await countRecentReplays(resultsDb, filter)) / REPLAYS_PER_PAGE))
            const items = replayModels(
                await recentReplays(resultsDb, { ...filter, limit: REPLAYS_PER_PAGE, offset }),
                await bestsFor(session),
            )
            return { searches: forms, pageCount, items }
        }
        // A watchable replay, with Delete for moderators; a deleted one only for moderators, with Restore.
        sonolus.replay.detailsHandler = async ({ session, itemName }) => {
            const id = replayIdOf(itemName)
            const user = session ? await sessions.user(session) : undefined
            const moderator = may(user, 'replays.moderate')
            const r = id === undefined ? undefined : await (moderator ? storedReplay : watchableReplay)(resultsDb, id)
            const entry = r && view.byName.get(r.levelName)
            if (!r || !entry) return 404
            const item = toReplayModel(r, entry, itemDeps, await bestsFor(session))
            const actions = moderator ? (r.deleted ? { restore: true } : { delete: true }) : {}
            return { item, description: item.description, actions, hasCommunity: false, leaderboards: [], sections: [] }
        }
        /** Logs what a moderator did, writes it to the activity log, and drops the boards' cached top records it may change. */
        const moderated = (line: string, event: Omit<ActivityEvent, 'title'>, boardId?: number) => {
            if (boardId === undefined) topRecords.clear()
            else topRecords.delete(boardId)
            ;(deps.results!.log ?? ((l: string) => console.log(`moderation: ${l}`)))(line)
            record({ ...event, title: line })
            // The player whose bests may have changed: a replay's player, or the target of a ban or a record removed.
            const player = typeof event.detail?.player === 'string' ? event.detail.player : event.target
            if (player) ratings?.recompute([player])
        }
        // Delete and restore. Anyone can call the route, so the permission is checked here again.
        sonolus.replay.submitActionHandler = async ({ session, itemName, value }) => {
            const user = session ? await sessions.user(session) : undefined
            if (!user) return 401
            const id = replayIdOf(itemName)
            if (!may(user, 'replays.moderate') || id === undefined) return 404
            const reason = value.type === 'delete' ? reasonOf(value.options.reason) : undefined
            const done =
                value.type === 'delete'
                    ? await deleteReplay(resultsDb, { id, by: user.id, ...(reason ? { reason } : {}) })
                    : value.type === 'restore'
                      ? await restoreReplay(resultsDb, id)
                      : undefined
            if (!done) return 400
            const verb = value.type === 'delete' ? 'deleted' : 'restored'
            moderated(
                `${user.name}#${user.handle} ${verb} replay ${id} of ${done.playerId}${reason ? `: ${reason}` : ''}`,
                {
                    actor: user,
                    kind: value.type === 'delete' ? 'replay.delete' : 'replay.restore',
                    target: String(id),
                    detail: { player: done.playerId, ...(reason ? { reason } : {}) },
                },
                done.leaderboardId,
            )
            return { key: '', hashes: [], shouldUpdateItem: true }
        }

        installUsers(sonolus.user as unknown as UserGroup, {
            db: resultsDb,
            sessions,
            may: (user, permission) => may(user, permission),
            onModerated: (line, event) => moderated(line, event),
            levels: () => view.byName,
            newVersions: servedNewVersions,
            onRating: (playerId, rating) => void ratings?.store(playerId, rating),
            levelItem: (entry, best, rating) => {
                const item = levelModel(entry, new Map([[entry.chart.name, best]]))
                // The rating after the achievement, the first tag.
                return { ...item, tags: [...item.tags.slice(0, 1), { title: ratingText(rating) }, ...item.tags.slice(1)] }
            },
            replays: async (filter, page, session) =>
                replayModels(await recentReplays(resultsDb, { ...filter, ...page }), await bestsFor(session)),
        })

        // Leaderboards: the open board, the player's place on it, the archived boards.
        const userOf = async (session: string | undefined) => (session ? sessions.user(session) : undefined)
        const scoredOf = (board: Board) => totalNotes(board.notes)
        leaderboardsFor = async (entry, session) => {
            const user = await userOf(session)
            const open = await openBoardOf(resultsDb, entry.chart.name)
            const withUser = !!(user && open && (await boardRecord(resultsDb, open.id, user.id)))
            return leaderboardsOf(await archivedBoardsOf(resultsDb, entry.chart.name), withUser)
        }
        /** The board a level's leaderboard names (none for an open board nobody has played yet), or 404. */
        const boardNamed = async (itemName: string, leaderboardName: string) => {
            const ref = parseBoardName(leaderboardName)
            if (!view.byName.has(itemName) || !ref) return 404
            if (ref.type !== 'archived') return { ref, board: await openBoardOf(resultsDb, itemName) }
            const board = await boardById(resultsDb, ref.id)
            return board?.archived && board.levelName === itemName ? { ref, board } : 404
        }
        sonolus.level.leaderboard.detailsHandler = async ({ itemName, leaderboardName, session }) => {
            const named = await boardNamed(itemName, leaderboardName)
            if (named === 404) return 404
            const { ref, board } = named
            if (ref.type === 'user') {
                const user = await userOf(session)
                if (!user) return 401
                const around = board ? await recordsAround(resultsDb, board.id, user.id, TOP_RECORDS) : []
                return { topRecords: around.map((r) => toRecordModel(r, scoredOf(board!))) }
            }
            if (!board) return { topRecords: [] }
            let top = topRecords.get(board.id)
            if (!top) topRecords.set(board.id, (top = await boardRecords(resultsDb, board.id, { limit: TOP_RECORDS })))
            return { topRecords: top.map((r) => toRecordModel(r, scoredOf(board))) }
        }
        sonolus.level.leaderboard.record.listHandler = async ({ itemName, leaderboardName, page, session }) => {
            const named = await boardNamed(itemName, leaderboardName)
            if (named === 404) return 404
            const { ref, board } = named
            if (ref.type === 'user') {
                const user = await userOf(session)
                if (!user) return 401
                const around = board ? await recordsAround(resultsDb, board.id, user.id, RECORDS_PER_PAGE) : []
                return { pageCount: 1, records: around.map((r) => toRecordModel(r, scoredOf(board!))) }
            }
            if (!board) return { pageCount: 1, records: [] }
            const pageCount = Math.max(1, Math.ceil((await countBoardRecords(resultsDb, board.id)) / RECORDS_PER_PAGE))
            const records = await boardRecords(resultsDb, board.id, { limit: RECORDS_PER_PAGE, offset: page * RECORDS_PER_PAGE })
            return { pageCount, records: records.map((r) => toRecordModel(r, scoredOf(board))) }
        }
        sonolus.level.leaderboard.record.detailsHandler = async ({ itemName, leaderboardName, recordName, session }) => {
            const named = await boardNamed(itemName, leaderboardName)
            const parsed = parseRecordName(recordName)
            if (named === 404 || !parsed || parsed.boardId !== named.board?.id) return 404
            const found = await boardRecord(resultsDb, parsed.boardId, parsed.playerId)
            if (!found) return 404
            const replay = found.replayId === undefined ? undefined : await watchableReplay(resultsDb, found.replayId)
            const entry = view.byName.get(itemName)!
            return { replays: replay ? [toReplayModel(replay, entry, itemDeps, await bestsFor(session))] : [] }
        }
    }

    const app = express()
    app.use(sessionsPerRequest)
    const onErrorResponse = deps.onErrorResponse
    if (onErrorResponse)
        app.use((req, res, next) => {
            const started = Date.now()
            res.on('finish', () => {
                if (res.statusCode >= 400)
                    onErrorResponse(`${res.statusCode} ${req.method} ${req.originalUrl} (${Date.now() - started} ms)`)
            })
            next()
        })
    // For an outside uptime monitor: 200 unless the status is Down, and no details.
    app.get('/healthz', (_req, res, next) => {
        if (!deps.status) return void res.json({ ok: true })
        deps.status.report().then((r) => res.status(r.state === 'down' ? 503 : 200).json({ ok: r.state !== 'down' }), next)
    })
    app.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', 'public, max-age=86400').send(ROBOTS_TXT)
    })
    if (db) {
        // A stored replay's files, for watching it: only the files of a replay that can be watched are served, from the
        // bucket once copied there.
        const serveReplayFile = async (kind: 'replay_data' | 'replay_configuration', key: string, res: express.Response) => {
            const file = /^[0-9a-f]{40}$/.test(key) ? await watchableReplayFile(db, kind, key) : undefined
            if (!file) return void res.status(404).end()
            const publisher = deps.publisher
            if (publisher && file.rescObject) return redirectTo(res, publisher.urlOf(file.rescObject))
            const stored = await deps.store.get(replayObject(kind, key))
            if (!stored) return void res.status(404).end()
            res.set({
                'content-type': 'application/octet-stream',
                'content-length': String(stored.size),
                'cache-control': 'public, max-age=31536000, immutable',
            })
            stored.stream.pipe(res)
            void publisher?.publish(kind, key)
        }
        // `/files/replay/data/<sha1>` and `/files/replay/configuration/<sha1>`, before the catalog's files.
        app.get('/files/replay/:item/:key', (req, res, next) => {
            const { item, key } = req.params
            if (item !== 'data' && item !== 'configuration') return void res.status(404).end()
            serveReplayFile(item === 'data' ? 'replay_data' : 'replay_configuration', key, res).catch(next)
        })
    }
    app.get('/files/:type/:item/:key', (req, res) => view.files.handler(req, res))
    app.use(sonolus.router)
    // An upload over the limits (ADMIN_UPLOAD_BYTES, four files) is refused before it is read whole.
    app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
        const code = (error as { code?: string } | undefined)?.code
        if (code === 'LIMIT_FILE_SIZE') return void res.status(413).end()
        if (code?.startsWith('LIMIT_')) return void res.status(400).end()
        next(error)
    })
    if (deps.share?.mode === 'spa') app.use(new SonolusSpaShare(deps.share.publicPath).router)
    if (deps.share?.mode === 'redirect') app.use(new SonolusRedirectShare(deps.share.root).router)
    /** What the catalog serves now, for the status post: songs, levels, unbuildable levels, hidden songs. */
    const counts = () => ({
        songs: view.catalog.songs.length,
        levels: view.entries.length,
        unbuildable: view.withheld.filter((e) => e.withheld.unbuildable).length,
        hidden: hidden.size,
    })
    return { app, sonolus, reload, catalog: () => view.catalog, counts, ratingsIdle: () => ratings?.idle() ?? Promise.resolve() }
}
