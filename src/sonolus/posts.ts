// The Posts screen (`sonolus.post`), for admins and moderators: the server's own posts (status, the log) and the
// activity log's rows as posts (`log-<id>`), found with the Activity search.
import type { PostItemModel } from '@sonolus/express'

import { ACTIVITY_GROUPS, type ActivityGroup, kindsVisibleTo } from '../admin/activity.js'
import type { Permission } from '../admin/permissions.js'
import type { SessionStore, SessionUser } from '../admin/sessions.js'
import { type ActivityRow, activityById, countActivity, listActivity } from '../db/activity.js'
import type { Database } from '../db/database.js'
import { literal, localized } from './text.js'

const PER_PAGE = 20
/** The log post's section: the newest rows a viewer may read. */
const LOG_SECTION_SIZE = 20
/** The log lines an activity post shows (a maintenance run's last ones). */
const LOG_LINES_SHOWN = 30

const GROUP_TITLES: Record<ActivityGroup, string> = {
    catalog: localized({ en: 'Catalog', ja: 'カタログ' }),
    songs: localized({ en: 'Songs', ja: '楽曲' }),
    moderation: localized({ en: 'Moderation', ja: 'モデレーション' }),
    server: '#SERVER',
    posts: '#POST',
}

/** Activity: the log's rows, for admins and moderators (the app adds its own keyword search, `quick`). */
export const POST_SEARCHES = {
    activity: {
        title: '#LOG',
        icon: 'book' as const,
        requireConfirmation: false,
        options: {
            group: {
                name: '#CATEGORY',
                required: false,
                type: 'multi' as const,
                values: Object.fromEntries((Object.keys(ACTIVITY_GROUPS) as ActivityGroup[]).map((g) => [g, { title: GROUP_TITLES[g], def: false }])),
            },
            who: { name: '#USER', required: false, type: 'text' as const, placeholder: '#USER', def: '', limit: 64, shortcuts: [] as string[] },
            failed: { name: localized({ en: 'Failed only', ja: '失敗のみ' }), required: false, type: 'toggle' as const, def: false },
        },
    },
}

type FormValue = { type: string; options: Record<string, unknown> }

/** The post group, typed loosely: its forms come from the constructor, whose types this module doesn't need. */
export type PostGroup = {
    infoHandler: (ctx: { session?: string }) => unknown
    listHandler: (ctx: { session?: string; search: FormValue; page: number }) => unknown
    detailsHandler: (ctx: { session?: string; itemName: string }) => unknown
    submitActionHandler: (ctx: { session?: string; itemName: string; value: FormValue }) => unknown
}

/** One of the server's own posts, opened by name, for those it allows. */
export type SpecialPost = {
    name: string
    /** Whether a signed-in player may open it. */
    allowed: (user: SessionUser) => boolean
    item: () => PostItemModel
    /** Its details: the description, actions and sections; the item's description and no actions without. */
    details?: (user: SessionUser) => Promise<{ description?: string; actions?: Record<string, unknown>; sections?: unknown[] }>
    /** Answers an action on it: a status, or nothing when done. */
    submit?: (user: SessionUser, value: FormValue) => Promise<number | undefined>
}

export type PostsDeps = {
    /** The activity log is kept in the database; without one there is none. */
    db?: Database
    sessions?: SessionStore
    may: (user: SessionUser | undefined, permission: Permission) => boolean
    /** The server's posts (status), in the Admin section for those they allow. The log post is added here. */
    specials?: SpecialPost[]
    banner?: unknown
}

export const LOG_POST = 'log'
const idOf = (prefix: string, name: string) => {
    const digits = new RegExp(`^${prefix}-([1-9][0-9]{0,15})$`).exec(name)?.[1]
    return digits === undefined ? undefined : Number(digits)
}

const ACTOR_NAMES: Record<string, string> = {
    server: '#SERVER',
    schedule: localized({ en: 'Schedule', ja: 'スケジュール' }),
    script: localized({ en: 'Script', ja: 'スクリプト' }),
}
const RUNNING = localized({ en: 'Running', ja: '実行中' })
const FAILED = localized({ en: 'Failed', ja: '失敗' })

/** An activity row as a post: its kind and outcome as tags; who did it as the author. */
const toActivityModel = (r: ActivityRow): PostItemModel => ({
    name: `log-${r.id}`,
    version: 1,
    title: literal(r.title),
    time: r.at.getTime(),
    author: r.actorName ?? ACTOR_NAMES[r.actorKind] ?? r.actorKind,
    tags: [
        { title: literal(r.kind) },
        ...(r.finishedAt === undefined ? [{ title: RUNNING, icon: 'clock' as const }] : r.ok === false ? [{ title: FAILED, icon: 'xMark' as const }] : []),
    ],
})

/** An activity post's description: its summary, the reason given, the rest of its details, and a run's last log lines. */
const activityDescription = (r: ActivityRow) => {
    const { reason, log, ...rest } = r.detail
    return [
        ...(r.summary ? [literal(r.summary)] : []),
        ...(typeof reason === 'string' && reason ? [`#REASON:#SEPARATOR_COLON:${literal(reason)}`] : []),
        ...Object.entries(rest).map(([key, value]) => literal(`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)),
        ...(Array.isArray(log) && log.length ? ['', ...log.slice(-LOG_LINES_SHOWN).map((line) => literal(String(line)))] : []),
    ].join('\n')
}

/** The markers the multi option sends, chosen ones only. */
const chosen = (value: unknown) =>
    value && typeof value === 'object' ? Object.entries(value as Record<string, unknown>).flatMap(([name, on]) => (on === true ? [name] : [])) : []

export const installPosts = (group: PostGroup, deps: PostsDeps) => {
    const { db } = deps
    const userOf = async (session: string | undefined) => (session && deps.sessions ? deps.sessions.user(session) : undefined)
    const pageCount = (count: number) => Math.max(1, Math.ceil(count / PER_PAGE))
    const done = { key: '', hashes: [] as string[] }

    /** The activity kinds a player may read: undefined for all, empty for none (and without a database). */
    const visibleKinds = (user: SessionUser | undefined) =>
        db ? kindsVisibleTo({ all: deps.may(user, 'activity.all'), moderation: deps.may(user, 'activity.moderation') }) : []
    const readsLog = (user: SessionUser | undefined) => visibleKinds(user)?.length !== 0

    const logPost: SpecialPost = {
        name: LOG_POST,
        allowed: readsLog,
        item: () => ({ name: LOG_POST, version: 1, title: '#LOG', time: Date.now(), author: '#SERVER', tags: [] }),
        details: async (user) => {
            const kinds = visibleKinds(user)
            const rows = await listActivity(db!, { ...(kinds ? { kinds } : {}), limit: LOG_SECTION_SIZE })
            return {
                description: localized({ en: 'What admins, moderators and the server did, newest first.', ja: '管理者・モデレーター・サーバーの操作履歴（新しい順）。' }),
                sections: [{ title: '#NEWEST', itemType: 'post', items: rows.map(toActivityModel), search: { value: { type: 'activity', rawOptions: {} } } }],
            }
        },
    }
    const specials = [...(deps.specials ?? []), logPost]
    const specialFor = (name: string) => specials.find((s) => s.name === name)

    group.infoHandler = async ({ session }) => {
        const user = await userOf(session)
        const admin = user ? specials.filter((s) => s.allowed(user)).map((s) => s.item()) : []
        return {
            searches: readsLog(user) ? { activity: true } : {},
            sections: admin.length ? [{ title: { en: 'Admin' }, itemType: 'post' as const, items: admin }] : [],
            ...(deps.banner ? { banner: deps.banner } : {}),
        }
    }

    group.listHandler = async ({ session, search, page }) => {
        const user = await userOf(session)
        const searches = readsLog(user) ? { activity: true } : {}
        const visible = visibleKinds(user)
        if (search.type !== 'activity' || visible?.length === 0) return { searches, pageCount: 1, items: [] }
        const groups = chosen(search.options.group).filter((g): g is ActivityGroup => g in ACTIVITY_GROUPS)
        const picked = groups.length ? groups.flatMap((g) => ACTIVITY_GROUPS[g] as readonly string[]) : undefined
        const kinds = picked && visible ? picked.filter((k) => visible.includes(k)) : (picked ?? visible)
        const who = typeof search.options.who === 'string' ? search.options.who.trim() : ''
        const filter = { ...(kinds ? { kinds } : {}), ...(who ? { actor: who } : {}), ...(search.options.failed === true ? { failedOnly: true } : {}) }
        const [rows, count] = await Promise.all([listActivity(db!, { ...filter, limit: PER_PAGE, offset: page * PER_PAGE }), countActivity(db!, filter)])
        return { searches, pageCount: pageCount(count), items: rows.map(toActivityModel) }
    }

    group.detailsHandler = async ({ session, itemName }) => {
        const special = specialFor(itemName)
        if (special) {
            // Signed out: 401 asks the app to sign in. Signed in but not allowed: the post does not exist.
            const user = await userOf(session)
            if (!user) return 401
            if (!special.allowed(user)) return 404
            // The details first: an item may show what they found (the status post's tag).
            const more = (await special.details?.(user)) ?? {}
            const item = special.item()
            return { item, description: more.description ?? item.description, actions: more.actions ?? {}, hasCommunity: false, leaderboards: [], sections: more.sections ?? [] }
        }
        const activityId = idOf('log', itemName)
        if (activityId === undefined) return 404
        const user = await userOf(session)
        const visible = visibleKinds(user)
        const row = visible?.length === 0 ? undefined : await activityById(db!, activityId)
        if (!row || (visible && !visible.includes(row.kind))) return 404
        return { item: toActivityModel(row), description: activityDescription(row), actions: {}, hasCommunity: false, leaderboards: [], sections: [] }
    }

    group.submitActionHandler = async ({ session, itemName, value }) => {
        const special = specialFor(itemName)
        if (!special) return 404
        const user = await userOf(session)
        if (!user) return 401
        if (!special.allowed(user) || !special.submit) return 404
        return (await special.submit(user, value)) ?? { ...done, shouldUpdateItem: true }
    }

    return {
        /** The #LOG button, for those who may read the log. */
        logButton: (user: SessionUser | undefined) => (readsLog(user) ? { type: 'post' as const, title: '#LOG', icon: 'book' as const, itemName: LOG_POST } : undefined),
    }
}
