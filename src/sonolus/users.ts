// The Players screen (`sonolus.user`), for everyone: you, the developers, the moderators and the newest players, and
// each player's profile, with their stats and newest replays. Those who may ban also see banned players, and ban
// and unban from a profile.
import type { DatabaseTag } from '@sonolus/core'
import type { LevelItemModel, ReplayItemModel, UserItemModel } from '@sonolus/express'

import type { ActivityEvent } from '../admin/activity.js'
import type { Permission, Role } from '../admin/permissions.js'
import type { SessionStore, SessionUser } from '../admin/sessions.js'
import { totalNotes } from 'sonolus-minimai-engine'
import { difficultyLabel, levelLabel } from '../catalog/schema.js'
import type { Entry } from '../catalog/search.js'
import type { Database } from '../db/database.js'
import { deletePlayerReplays, recordsWithoutReplay, removeRecord, restorePlayerReplays } from '../db/moderation.js'
import {
    type Ban,
    type Player,
    bannedPlayers,
    banPlayer,
    countBanned,
    countPlayers,
    countRanked,
    rankedPlayers,
    newestPlayers,
    playerById,
    playersWithRole,
    profileBests,
    unbanPlayer,
} from '../db/players.js'
import type { ReplayFilter } from '../db/results.js'
import { type ShownScore, ratingText } from '../scoring/display.js'
import { type RatedBest, playerRating } from '../scoring/rating.js'
import { ratingInputs } from './ratings.js'
import { statsLines } from '../scoring/stats.js'
import { REPLAY_ADVANCED } from './forms.js'
import {
    BAN,
    BANNED_FOR_GOOD,
    BAN_DURATION,
    BAN_DURATIONS,
    BANNED_PERMANENTLY,
    DELETE_REPLAY,
    PLAY_SIGNED_OUT,
    REMOVE_RECORD,
    RESTORE_REPLAY,
    UNBAN,
    bannedUntil,
    bannedUntilLine,
} from './localization.js'
import { literal, localized, withNote } from './text.js'

const PER_PAGE = 20
const SECTION_SIZE = 5
/** The longest ban reason kept. */
const REASON_LIMIT = 500

const playerOption = {
    name: '#USER',
    required: false,
    type: 'text' as const,
    def: '',
    placeholder: '#USER',
    limit: 64,
    shortcuts: [],
}

/** One player's replays. Not offered in any list: a profile's #REPLAY section opens it. */
const PLAYER_SEARCH = { title: '#REPLAY', requireConfirmation: false, options: { player: playerOption } }

/**
 * The user list's searches: Newest, offered to everyone (the app adds its own keyword search, `quick`), and Banned,
 * for those who may ban. `player` is here too because a profile's #REPLAY section names it, and a section's search
 * is written with its own group's forms.
 */
export const USER_SEARCHES = {
    joined: { title: '#NEWEST', requireConfirmation: false, options: {} },
    rating: { title: withNote('#RANKING', '#RATING'), icon: 'ranking' as const, requireConfirmation: false, options: {} },
    banned: { title: '#BANNED', icon: 'lock' as const, requireConfirmation: false, options: {} },
    player: PLAYER_SEARCH,
}

/** The replay list's searches: Advanced for everyone, Deleted for moderators, and the profile's `player`. */
export const REPLAY_SEARCHES = {
    advanced: REPLAY_ADVANCED,
    deleted: {
        title: '#DELETED',
        icon: 'delete' as const,
        requireConfirmation: false,
        options: { author: REPLAY_ADVANCED.options.author },
    },
    player: PLAYER_SEARCH,
}

const reasonOption = {
    name: '#REASON',
    required: false,
    type: 'textArea' as const,
    def: '',
    placeholder: '#REASON',
    limit: 500,
    shortcuts: [],
}

/** A replay's actions, for moderators: Delete on a watchable one, Restore on a deleted one. */
export const REPLAY_ACTIONS = {
    delete: { title: '#DELETE', icon: 'delete' as const, requireConfirmation: true, options: { reason: reasonOption } },
    restore: { title: '#RESTORE', icon: 'restore' as const, requireConfirmation: true, options: {} },
}

/** A reason as kept: one line, at most 500 characters; undefined when empty. */
export const reasonOf = (raw: unknown) =>
    (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, REASON_LIMIT) : '') || undefined

/** A record's value in Remove Record: `b` and its board id (a select's values are an object, where integer-like keys would go before None). */
const RECORD_PREFIX = 'b'

/**
 * Remove Record: a select of the player's records without a replay, by board id, after None, which is chosen at first
 * (a required select at its default isn't sent by the app; None removes nothing). The profile gives the select with its
 * values; the form given to sonolus-express reads the value as text (a select there takes only its own values).
 */
function removeRecordForm(records: Record<string, string>) {
    const record = Object.keys(records).length
        ? { name: '#LEVEL', required: false, type: 'select' as const, def: 'none', values: { none: '#NONE', ...records } }
        : { name: '#LEVEL', required: false, type: 'text' as const, def: '', placeholder: '#LEVEL', limit: 20, shortcuts: [] as string[] }
    return { title: localized(REMOVE_RECORD), icon: 'delete' as const, requireConfirmation: true, options: { record } }
}

/** How long a ban lasts, in days; none: until lifted. */
const BAN_DAYS: Record<keyof typeof BAN_DURATIONS, number | undefined> = { day: 1, week: 7, month: 30, permanent: undefined }

/** A profile's actions, for those who may ban. */
export const USER_ACTIONS = {
    ban: {
        title: localized(BAN),
        icon: 'lock' as const,
        requireConfirmation: true,
        options: {
            reason: reasonOption,
            duration: {
                name: localized(BAN_DURATION),
                required: false,
                type: 'select' as const,
                def: 'week',
                values: Object.fromEntries(Object.entries(BAN_DURATIONS).map(([name, title]) => [name, localized(title)])),
            },
            deleteReplays: { name: localized(DELETE_REPLAY), required: false, type: 'toggle' as const, def: false },
        },
    },
    unban: {
        title: localized(UNBAN),
        icon: 'unlock' as const,
        requireConfirmation: true,
        // The replays the ban deleted (Delete Replay); any deleted on their own stay deleted.
        options: { restoreReplays: { name: localized(RESTORE_REPLAY), required: false, type: 'toggle' as const, def: false } },
    },
    removeRecord: removeRecordForm({}),
}

const ROLE_TAGS: Record<Role, DatabaseTag> = {
    admin: { title: '#DEVELOPER', icon: 'settings' },
    moderator: { title: '#MODERATOR', icon: 'star' },
}
const BANNED_TAG: DatabaseTag = { title: '#BANNED', icon: 'lock' }

/**
 * A player's item. The #BANNED tag only for those who may ban (nobody else is shown a banned player); the rating in
 * the ranking and on their profile.
 */
export const toUserModel = (p: Player, mayBan = false, withRating = false): UserItemModel => ({
    name: p.id,
    title: `${p.name}#${p.handle}`,
    handle: p.handle,
    tags: [
        ...(['admin', 'moderator'] as const).filter((role) => p.roles.includes(role)).map((role) => ROLE_TAGS[role]),
        ...(mayBan && p.ban ? [BANNED_TAG] : []),
        ...(withRating ? [{ title: ratingText(p.rating), icon: 'ranking' as const }] : []),
    ],
})

/** `2026-12-21 13:00 UTC`. */
const utc = (date: Date) => `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`

const reasonLine = (ban: Ban) => (ban.reason ? [`#REASON:#SEPARATOR_COLON:${literal(ban.reason)}`] : [])

/** What a banned player's sign-in answers with, one Sonolus text a line (the app shows each on its own row). */
export const banMessage = (ban: Ban) =>
    [localized(ban.until ? bannedUntil(utc(ban.until)) : BANNED_FOR_GOOD), ...reasonLine(ban), localized(PLAY_SIGNED_OUT)].join('\n')

/** The lines a profile adds for those who may ban. */
const banLines = (ban: Ban) => [localized(ban.until ? bannedUntilLine(utc(ban.until)) : BANNED_PERMANENTLY), ...reasonLine(ban)]

type FormValue = { type: string; options: Record<string, unknown> }

/** The user group, typed loosely: sonolus-express reads its options from the constructor, but its types leave them out. */
export type UserGroup = {
    infoHandler: (ctx: { session?: string }) => unknown
    listHandler: (ctx: { session?: string; search: FormValue; page: number }) => unknown
    detailsHandler: (ctx: { session?: string; itemName: string }) => unknown
    submitActionHandler: (ctx: { session?: string; itemName: string; value: FormValue }) => unknown
}

export type UsersDeps = {
    db: Database
    sessions: SessionStore
    /** Whether a signed-in player may do this. */
    may: (user: SessionUser, permission: Permission) => boolean
    /** After a ban, an unban or a record removed, with what was done: boards' cached records are cleared, and it is logged. */
    onModerated: (line: string, event: Omit<ActivityEvent, 'title'>) => void
    /** The levels served now, by name: what a profile counts. */
    levels: () => ReadonlyMap<string, Entry>
    /** The versions whose levels are new for the rating. */
    newVersions: () => ReadonlySet<string>
    /** A level counted in a profile's rating, with that player's score and the level's rating as tags. */
    levelItem: (entry: Entry, best: ShownScore, rating: number) => LevelItemModel
    /** A profile found its player's stored rating wrong: here is the right one. */
    onRating?: (playerId: string, rating: number) => void
    /** A player's newest replays as items, of levels still served. */
    replays: (filter: ReplayFilter, page: { limit: number; offset?: number }, session: string | undefined) => Promise<ReplayItemModel[]>
}

/** Whose replays a viewer sees of a player: all of their own, only the accepted ones of anyone else's. */
export const replayFilterFor = (playerId: string, viewerId: string | undefined): ReplayFilter => ({
    playerId,
    acceptedOnly: playerId !== viewerId,
})

/** A player a moderator may ban: none with a role, and not yourself. */
const bannable = (player: Player, viewer: SessionUser) => player.roles.length === 0 && player.id !== viewer.id

export const installUsers = (group: UserGroup, deps: UsersDeps) => {
    const { db, sessions } = deps
    /** A player's rating from their bests now, as their profile works it out. */
    const ratingNow = async (playerId: string) => {
        const levels = deps.levels()
        const bests = (await profileBests(db, playerId)).filter((b) => levels.has(b.levelName))
        return playerRating(ratingInputs(bests, levels, deps.newVersions())).rating
    }
    /** The signed-in player and whether they may ban, and moderate replays. */
    const viewerOf = async (session: string | undefined) => {
        const viewer = session ? await sessions.user(session) : undefined
        return {
            viewer,
            mayBan: !!viewer && deps.may(viewer, 'players.ban'),
            mayModerate: !!viewer && deps.may(viewer, 'replays.moderate'),
        }
    }
    /** `Song [Master 13+]`, by board id: the records Remove Record offers, of levels still served. */
    const removableRecords = async (playerId: string) => {
        const levels = deps.levels()
        return Object.fromEntries(
            (await recordsWithoutReplay(db, playerId)).flatMap(({ boardId, levelName }) => {
                const entry = levels.get(levelName)
                return entry
                    ? [
                          [
                              `${RECORD_PREFIX}${boardId}`,
                              `${entry.song.title} [${difficultyLabel(entry.song, entry.chart)} ${entry.chart.level}]`,
                          ],
                      ]
                    : []
            }),
        )
    }
    const searchesFor = (mayBan: boolean) => ({ joined: true, rating: true, ...(mayBan ? { banned: true } : {}) })
    const pageCount = (count: number) => Math.max(1, Math.ceil(count / PER_PAGE))

    group.infoHandler = async ({ session }) => {
        const { viewer, mayBan } = await viewerOf(session)
        const me = viewer && (await playerById(db, viewer.id))
        const [developers, moderators, banned, newest, ranked] = await Promise.all([
            playersWithRole(db, 'admin'),
            playersWithRole(db, 'moderator'),
            mayBan ? bannedPlayers(db, { limit: SECTION_SIZE }) : [],
            newestPlayers(db, { limit: SECTION_SIZE, withBanned: mayBan }),
            rankedPlayers(db, { limit: SECTION_SIZE, withBanned: mayBan }),
        ])
        const section = (title: string, players: Player[], icon?: 'settings' | 'star' | 'lock') => ({
            title,
            ...(icon ? { icon } : {}),
            itemType: 'user' as const,
            items: players.map((p) => toUserModel(p, mayBan)),
        })
        return {
            searches: searchesFor(mayBan),
            sections: [
                ...(me ? [section('#USER', [me])] : []),
                ...(developers.length ? [section('#DEVELOPER', developers, 'settings')] : []),
                ...(moderators.length ? [section('#MODERATOR', moderators, 'star')] : []),
                ...(banned.length
                    ? [{ ...section('#BANNED', banned, 'lock'), search: { value: { type: 'banned', rawOptions: {} } } }]
                    : []),
                { ...section('#NEWEST', newest), search: { value: { type: 'joined', rawOptions: {} } } },
                ...(ranked.length
                    ? [
                          {
                              title: withNote('#RANKING', '#RATING'),
                              icon: 'ranking' as const,
                              itemType: 'user' as const,
                              items: ranked.map((p) => toUserModel(p, mayBan, true)),
                              search: { value: { type: 'rating', rawOptions: {} } },
                          },
                      ]
                    : []),
            ],
        }
    }

    group.listHandler = async ({ session, search, page }) => {
        const { mayBan } = await viewerOf(session)
        const offset = page * PER_PAGE
        if (search.type === 'rating') {
            const [players, count] = await Promise.all([
                rankedPlayers(db, { limit: PER_PAGE, offset, withBanned: mayBan }),
                countRanked(db, mayBan),
            ])
            return { searches: searchesFor(mayBan), pageCount: pageCount(count), items: players.map((p) => toUserModel(p, mayBan, true)) }
        }
        if (search.type === 'banned') {
            if (!mayBan) return { searches: searchesFor(false), pageCount: 1, items: [] }
            const [players, count] = await Promise.all([bannedPlayers(db, { limit: PER_PAGE, offset }), countBanned(db)])
            return { searches: searchesFor(true), pageCount: pageCount(count), items: players.map((p) => toUserModel(p, true)) }
        }
        const raw = search.type === 'quick' ? search.options.keywords : undefined
        const list = { keywords: typeof raw === 'string' ? raw.trim() : '', withBanned: mayBan }
        const [players, count] = await Promise.all([newestPlayers(db, { ...list, limit: PER_PAGE, offset }), countPlayers(db, list)])
        return { searches: searchesFor(mayBan), pageCount: pageCount(count), items: players.map((p) => toUserModel(p, mayBan)) }
    }

    group.detailsHandler = async ({ session, itemName }) => {
        const player = await playerById(db, itemName)
        const { viewer, mayBan, mayModerate } = await viewerOf(session)
        // A banned player isn't there for those who may not ban.
        if (!player || (player.ban && !mayBan)) return 404
        const levels = deps.levels()
        const [bests, replays, removable] = await Promise.all([
            profileBests(db, player.id),
            deps.replays({ ...replayFilterFor(player.id, viewer?.id), withBanned: mayBan }, { limit: SECTION_SIZE }, session),
            mayModerate ? removableRecords(player.id) : {},
        ])
        const banActions = viewer && mayBan && bannable(player, viewer) ? (player.ban ? { unban: true } : { ban: true }) : {}
        const visible = bests.filter((b) => levels.has(b.levelName))
        const stats = statsLines(visible, levels.size)
        const rated = playerRating(ratingInputs(visible, levels, deps.newVersions()))
        // The stored rating (the ranking's) put right if it went wrong.
        if (rated.rating !== player.rating) deps.onRating?.(player.id, rated.rating)
        const dxOf = new Map(visible.map((b) => [b.levelName, b.topDxScore]))
        const ratingSection = (note: '#NEWEST' | '#OLDEST', counted: RatedBest[]) =>
            counted.length
                ? [
                      {
                          title: withNote('#RATING', note),
                          icon: 'ranking' as const,
                          itemType: 'level' as const,
                          items: counted.map((r) =>
                              deps.levelItem(
                                  levels.get(r.levelName)!,
                                  { achievementUnits: r.achievementUnits, dxScore: dxOf.get(r.levelName) ?? 0, grade: r.topGrade },
                                  r.rating,
                              ),
                          ),
                      },
                  ]
                : []
        return {
            item: toUserModel({ ...player, rating: rated.rating }, mayBan, true),
            description: [ratingText(rated.rating), ...stats, ...(player.ban ? banLines(player.ban) : [])].join('\n'),
            actions: { ...banActions, ...(Object.keys(removable).length ? { removeRecord: removeRecordForm(removable) } : {}) },
            hasCommunity: false,
            leaderboards: [],
            sections: [
                {
                    title: '#REPLAY',
                    icon: 'replay',
                    itemType: 'replay',
                    items: replays,
                    search: { value: { type: 'player', rawOptions: { player: player.id } } },
                },
                ...ratingSection('#NEWEST', rated.newest),
                ...ratingSection('#OLDEST', rated.oldest),
            ],
        }
    }

    // Ban, unban and Remove Record. Anyone can call the route, so the permission and the target are checked here again.
    group.submitActionHandler = async ({ session, itemName, value }) => {
        const { viewer, mayBan, mayModerate } = await viewerOf(session)
        if (!viewer) return 401
        const removing = value.type === 'removeRecord'
        const player = (removing ? mayModerate : mayBan) ? await playerById(db, itemName) : undefined
        if (!player) return 404
        const who = `${viewer.name}#${viewer.handle}`
        const whom = `${player.name}#${player.handle} (${player.id})`
        if (removing) {
            const raw = value.options.record
            const boardId = typeof raw === 'string' && raw.startsWith(RECORD_PREFIX) ? Number(raw.slice(RECORD_PREFIX.length)) : NaN
            if (!Number.isSafeInteger(boardId)) return 400
            // What the record was and what it counted for, kept for the log: its rating either side of the removal.
            const ratingBefore = await ratingNow(player.id)
            const removed = await removeRecord(db, player.id, boardId)
            if (!removed) return 400
            const entry = deps.levels().get(removed.levelName)
            deps.onModerated(`${who} removed the record of ${whom} on board ${boardId}`, {
                actor: viewer,
                kind: 'record.remove',
                target: player.id,
                detail: {
                    board: boardId,
                    level: removed.levelName,
                    levelLabel: entry ? levelLabel(entry.song, entry.chart) : removed.levelName,
                    playerName: `${player.name}#${player.handle}`,
                    record: {
                        achievementUnits: removed.achievementUnits,
                        dxScore: removed.dxScore,
                        maxCombo: removed.maxCombo,
                        grade: removed.grade,
                        ...(entry?.chart.notes ? { scoredNotes: totalNotes(entry.chart.notes) } : {}),
                    },
                    place: removed.place,
                    rating: { before: ratingBefore, after: await ratingNow(player.id) },
                },
            })
            return { key: '', hashes: [], shouldUpdateItem: true }
        }
        if (!bannable(player, viewer)) return 400
        if (value.type === 'unban') {
            const ban = player.ban
            const restored =
                value.options.restoreReplays === true && mayModerate && ban?.by
                    ? await restorePlayerReplays(db, { playerId: player.id, by: ban.by, deletedAt: ban.at })
                    : 0
            await unbanPlayer(db, player.id)
            deps.onModerated(`${who} unbanned ${whom}${restored ? `; ${restored} replays restored` : ''}`, {
                actor: viewer,
                kind: 'player.unban',
                target: player.id,
                detail: { playerName: `${player.name}#${player.handle}`, ...(restored ? { restored } : {}) },
            })
        } else {
            const reason = reasonOf(value.options.reason)
            const duration = value.options.duration
            const days = typeof duration === 'string' && duration in BAN_DAYS ? BAN_DAYS[duration as keyof typeof BAN_DAYS] : BAN_DAYS.week
            const at = new Date()
            const until = days === undefined ? undefined : new Date(at.getTime() + days * 24 * 60 * 60 * 1000)
            await banPlayer(db, { playerId: player.id, by: viewer.id, at, ...(reason ? { reason } : {}), ...(until ? { until } : {}) })
            const deleted =
                value.options.deleteReplays === true && mayModerate
                    ? await deletePlayerReplays(db, { playerId: player.id, by: viewer.id, reason, at })
                    : 0
            deps.onModerated(
                `${who} banned ${whom} ${until ? `until ${utc(until)}` : 'until unbanned'}${reason ? `: ${reason}` : ''}` +
                    (deleted ? `; ${deleted} replays deleted` : ''),
                {
                    actor: viewer,
                    kind: 'player.ban',
                    target: player.id,
                    detail: {
                        playerName: `${player.name}#${player.handle}`,
                        ...(reason ? { reason } : {}),
                        until: until ? utc(until) : 'unbanned',
                        ...(deleted ? { deleted } : {}),
                    },
                },
            )
        }
        return { key: '', hashes: [], shouldUpdateItem: true }
    }
}
