// Results: submitting plays, the replay screen and its moderation, the users screen, and leaderboards. They share
// the boards' cached top records, which a moderated replay drops.

import { levelText, normalizeText, ratingOf } from '../catalog/search.js'
import type { SessionUser } from '../admin/sessions.js'
import {
    type Board,
    type BoardRecord,
    archivedBoardsOf,
    boardById,
    boardRecord,
    boardRecords,
    countBoardRecords,
    openBoardOf,
    recordsAround,
} from '../db/leaderboards.js'
import { deleteReplay, restoreReplay } from '../db/moderation.js'
import { playerById } from '../db/players.js'
import { levelLabel } from '../catalog/schema.js'
import type { ActivityEvent } from '../admin/activity.js'
import { totalNotes } from 'sonolus-minimai-engine'
import {
    type ListedReplay,
    type ReplayFilter,
    type ReplayOrder,
    countDeletedReplays,
    countRecentReplays,
    deletedReplays,
    recentReplays,
    storedReplay,
    watchableReplay,
} from '../db/results.js'
import { levelDataFrom } from '../results/levelData.js'
import { type ServedLevel, createResults } from '../results/results.js'
import { type ReplaySearch, toReplaySearch } from './forms.js'
import { type Bests, levelDataKey } from './levelItem.js'
import { replayIdOf, toReplayModel } from './replayItem.js'
import { RECORDS_PER_PAGE, TOP_RECORDS, leaderboardsOf, parseBoardName, parseRecordName, toRecordModel } from './leaderboardItem.js'
import { withNote } from './text.js'
import { ratingText } from '../scoring/display.js'
import { type UserGroup, installUsers, reasonOf, replayFilterFor } from './users.js'
import type { ServerItemLeaderboardModel } from '@sonolus/express'
import type { Entry } from '../catalog/search.js'
import type { AppDeps } from './appDeps.js'
import type { Admin } from './parts/admin.js'
import type { Auth } from './parts/auth.js'
import type { CatalogState } from './parts/catalog.js'
import type { Items } from './parts/items.js'
import type { SonolusApp } from './parts/sonolus.js'

/** How many replays each section of the replay screen shows, and a replay list page. */
export const RECENT_REPLAYS = 5
export const REPLAYS_PER_PAGE = 20

/** A level's leaderboards on its details. */
export type LeaderboardsFor = (entry: Entry, session: string | undefined) => Promise<ServerItemLeaderboardModel[]>

/** What this screen uses. */
export type ResultsParts = {
    sonolus: SonolusApp
    catalogState: CatalogState
    items: Items
    auth: Auth
    adminTools: Admin
    deps: Pick<AppDeps, 'builders' | 'publisher' | 'store'>
}

export const installResults = (parts: ResultsParts, resultsDeps: NonNullable<AppDeps['results']>) => {
    const { sonolus, catalogState, auth, adminTools, deps } = parts
    const { newVersions: servedNewVersions, ratings } = catalogState
    const { itemDeps, levelModel } = parts.items
    const { sessions, may, bestsFor } = auth
    const { record } = adminTools
    if (!sessions) throw new Error('submitting results needs sign-in: pass sessions')
    const levelData = levelDataFrom(deps.store, () => catalogState.current().index, deps.builders)
    const servedLevel = (levelName: string): ServedLevel | undefined => {
        const entry = catalogState.current().byName.get(levelName)
        return entry?.chart.notesHash
            ? { dataKey: levelDataKey(entry.song, entry.chart, itemDeps), notesHash: entry.chart.notesHash }
            : undefined
    }
    // Each board's top records on level details, kept until a record on the board changes.
    const topRecords = new Map<number, BoardRecord[]>()
    const results = createResults({
        ...resultsDeps,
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
    const resultsDb = resultsDeps.db
    const replayModels = (replays: ListedReplay[], bests: Bests | undefined) =>
        replays.flatMap((r) => {
            const entry = catalogState.current().byName.get(r.levelName)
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
        return catalogState.current().entries.flatMap((entry) => {
            let t = catalogState.current().levelTexts.get(entry)
            if (t === undefined) catalogState.current().levelTexts.set(entry, (t = levelText(entry)))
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
        ...(q.sort.startsWith('rating')
            ? { ratings: new Map(catalogState.current().entries.map((e) => [e.chart.name, ratingOf(e.chart)])) }
            : {}),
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
        const items = replayModels(await recentReplays(resultsDb, { ...filter, limit: REPLAYS_PER_PAGE, offset }), await bestsFor(session))
        return { searches: forms, pageCount, items }
    }
    // A watchable replay, with Delete for moderators; a deleted one only for moderators, with Restore.
    sonolus.replay.detailsHandler = async ({ session, itemName }) => {
        const id = replayIdOf(itemName)
        const user = session ? await sessions.user(session) : undefined
        const moderator = may(user, 'replays.moderate')
        const r = id === undefined ? undefined : await (moderator ? storedReplay : watchableReplay)(resultsDb, id)
        const entry = r && catalogState.current().byName.get(r.levelName)
        if (!r || !entry) return 404
        const item = toReplayModel(r, entry, itemDeps, await bestsFor(session))
        const actions = moderator ? (r.deleted ? { restore: true } : { delete: true }) : {}
        return { item, description: item.description, actions, hasCommunity: false, leaderboards: [], sections: [] }
    }
    /** Logs what a moderator did, writes it to the activity log, and drops the boards' cached top records it may change. */
    const moderated = (line: string, event: Omit<ActivityEvent, 'title'>, boardId?: number) => {
        if (boardId === undefined) topRecords.clear()
        else topRecords.delete(boardId)
        ;(resultsDeps.log ?? ((l: string) => console.log(`moderation: ${l}`)))(line)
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
        // Who and which level, as players name them, kept for the log.
        const [owner, board] = await Promise.all([playerById(resultsDb, done.playerId), boardById(resultsDb, done.leaderboardId)])
        const entry = board && catalogState.current().byName.get(board.levelName)
        const verb = value.type === 'delete' ? 'deleted' : 'restored'
        moderated(
            `${user.name}#${user.handle} ${verb} replay ${id} of ${done.playerId}${reason ? `: ${reason}` : ''}`,
            {
                actor: user,
                kind: value.type === 'delete' ? 'replay.delete' : 'replay.restore',
                target: String(id),
                detail: {
                    player: done.playerId,
                    ...(owner ? { playerName: `${owner.name}#${owner.handle}` } : {}),
                    ...(entry ? { levelLabel: levelLabel(entry.song, entry.chart) } : board ? { levelLabel: board.levelName } : {}),
                    ...(reason ? { reason } : {}),
                },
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
        levels: () => catalogState.current().byName,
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
    const leaderboardsFor: LeaderboardsFor = async (entry, session) => {
        const user = await userOf(session)
        const open = await openBoardOf(resultsDb, entry.chart.name)
        const withUser = !!(user && open && (await boardRecord(resultsDb, open.id, user.id)))
        return leaderboardsOf(await archivedBoardsOf(resultsDb, entry.chart.name), withUser)
    }
    /** The board a level's leaderboard names (none for an open board nobody has played yet), or 404. */
    const boardNamed = async (itemName: string, leaderboardName: string) => {
        const ref = parseBoardName(leaderboardName)
        if (!catalogState.current().byName.has(itemName) || !ref) return 404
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
        const entry = catalogState.current().byName.get(itemName)!
        return { replays: replay ? [toReplayModel(replay, entry, itemDeps, await bestsFor(session))] : [] }
    }
    return { leaderboardsFor }
}
