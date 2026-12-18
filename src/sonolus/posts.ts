// The Posts screen (`sonolus.post`): announcements admins write and every player reads, with a badge of the player's
// unread ones on the Posts button; and, for admins and moderators, the server's own posts (maintenance, status, the
// log) and the activity log's rows as posts (`log-<id>`), found with the Activity search.
import type { Srl } from '@sonolus/core'
import type { PostItemModel } from '@sonolus/express'

import { ACTIVITY_GROUPS, type ActivityEvent, type ActivityGroup, kindsVisibleTo } from '../admin/activity.js'
import type { Permission } from '../admin/permissions.js'
import type { SessionStore, SessionUser } from '../admin/sessions.js'
import { type ActivityRow, activityById, countActivity, listActivity } from '../db/activity.js'
import type { Database } from '../db/database.js'
import { type Post, createPost, deletePost, editPost, loadPosts, markRead, setPinned, unreadPosts } from '../db/posts.js'
import { literal, localized } from './text.js'
import { authorUserOf } from './userItem.js'

const PER_PAGE = 20
const NEWEST_SIZE = 5
const TITLE_LIMIT = 100
const BODY_LIMIT = 4000
/** The log post's section: the newest rows a viewer may read. */
const LOG_SECTION_SIZE = 20
/** The log lines an activity post shows (a maintenance run's last ones). */
const LOG_LINES_SHOWN = 30

const text = (name: string, def = '', required = false, limit = TITLE_LIMIT) =>
    ({ name, required, type: 'text', placeholder: name, def, limit, shortcuts: [] as string[] }) as const
const textArea = (name: string, def = '', limit = BODY_LIMIT) =>
    ({ name, required: false, type: 'textArea', placeholder: name, def, limit, shortcuts: [] as string[] }) as const
const toggle = (name: string) => ({ name, required: false, type: 'toggle', def: false }) as const

/** Writing a post, for those who may (`posts.write`). */
export const POST_CREATES = {
    post: {
        title: '#CREATE',
        icon: 'plus' as const,
        requireConfirmation: false,
        options: { title: text('#TITLE', '', true), body: textArea('#CONTENT'), pin: toggle('#PIN') },
    },
}

const GROUP_TITLES: Record<ActivityGroup, string> = {
    catalog: localized({ en: 'Catalog', ja: 'カタログ' }),
    songs: localized({ en: 'Songs', ja: '楽曲' }),
    moderation: localized({ en: 'Moderation', ja: 'モデレーション' }),
    server: '#SERVER',
    posts: '#POST',
}

/**
 * Newest: what #NEWEST's "more" opens, every post newest first. Activity: the log's rows, for admins and moderators.
 * Neither is a keyword search: the app adds its own (`quick`).
 */
export const POST_SEARCHES = {
    newest: { title: '#NEWEST', requireConfirmation: false, options: {} },
    activity: {
        title: '#LOG',
        icon: 'book' as const,
        requireConfirmation: false,
        options: {
            group: {
                name: '#CATEGORY',
                required: false,
                type: 'multi' as const,
                values: Object.fromEntries(
                    (Object.keys(ACTIVITY_GROUPS) as ActivityGroup[]).map((g) => [g, { title: GROUP_TITLES[g], def: false }]),
                ),
            },
            who: text('#USER', '', false, 64),
            failed: toggle(localized({ en: 'Failed only', ja: '失敗のみ' })),
        },
    },
}

/** The Edit form, filled with a post's title and body. A blank field keeps what the post has. */
const editForm = (title = '', body = '') => ({
    title: '#EDIT',
    icon: 'edit' as const,
    description: {
        en: 'A blank field keeps what the post has. Mark as new makes it unread for everyone again.',
        ja: '空欄の項目は変更されません。「新着にする」で全員の未読に戻ります。',
    },
    requireConfirmation: false,
    options: {
        title: text('#TITLE', title),
        body: textArea('#CONTENT', body),
        markAsNew: toggle(localized({ en: 'Mark as new', ja: '新着にする' })),
    },
})

/** A post's actions, for those who may write posts. */
export const POST_ACTIONS = {
    edit: editForm(),
    pin: { title: '#PIN', icon: 'pin' as const, requireConfirmation: false, options: {} },
    unpin: { title: '#UNPIN', icon: 'pin' as const, requireConfirmation: false, options: {} },
    delete: { title: '#DELETE', icon: 'delete' as const, requireConfirmation: true, options: { reason: textArea('#REASON', '', 500) } },
}

type FormValue = { type: string; options: Record<string, unknown> }

/** The post group, typed loosely: its forms come from the constructor, whose types this module doesn't need. */
export type PostGroup = {
    infoHandler: (ctx: { session?: string }) => unknown
    listHandler: (ctx: { session?: string; search: FormValue; page: number }) => unknown
    detailsHandler: (ctx: { session?: string; itemName: string }) => unknown
    createHandler?: (ctx: { session?: string; value: FormValue }) => unknown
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
    /** Posts and the activity log are kept in the database; without one there are neither. */
    db?: Database
    sessions?: SessionStore
    may: (user: SessionUser | undefined, permission: Permission) => boolean
    /** The posts at startup (`loadPosts`), newest first. */
    posts: Post[]
    /** The server's posts (maintenance, status), in the Admin section for those they allow. The log post is added here. */
    specials?: SpecialPost[]
    banner?: unknown
    /** The image every post shows: posts have none of their own. */
    thumbnail?: Srl
    /** Hears each change to a post (who, what), for stdout. */
    log?: (line: string) => void
    /** Writes each change to a post to the activity log. */
    record?: (e: ActivityEvent) => void
}

export const LOG_POST = 'log'
export const postName = (id: number) => `post-${id}`
const idOf = (prefix: string, name: string) => {
    const digits = new RegExp(`^${prefix}-([1-9][0-9]{0,15})$`).exec(name)?.[1]
    return digits === undefined ? undefined : Number(digits)
}

const toPostModel = (p: Post, thumbnail?: Srl): PostItemModel => ({
    name: postName(p.id),
    version: 1,
    title: p.title,
    time: p.publishedAt.getTime(),
    author: p.authorName === undefined ? '#SERVER' : `${p.authorName}#${p.authorHandle}`,
    ...authorUserOf(p.authorId, p.authorName, p.authorHandle),
    tags: p.pinnedAt ? [{ title: '#PINNED' }] : [],
    ...(thumbnail ? { thumbnail } : {}),
})

const ACTOR_NAMES: Record<string, string> = {
    server: '#SERVER',
    schedule: localized({ en: 'Schedule', ja: 'スケジュール' }),
    script: localized({ en: 'Script', ja: 'スクリプト' }),
}
const RUNNING = localized({ en: 'Running', ja: '実行中' })
const FAILED = localized({ en: 'Failed', ja: '失敗' })

/** An activity row as a post: its kind and outcome as tags; who did it as the author (`name#handle` for a player). */
const toActivityModel = (r: ActivityRow): PostItemModel => ({
    name: `log-${r.id}`,
    version: 1,
    title: literal(r.title),
    time: r.at.getTime(),
    author:
        r.actorName !== undefined && r.actorHandle !== undefined
            ? `${r.actorName}#${r.actorHandle}`
            : (r.actorName ?? ACTOR_NAMES[r.actorKind] ?? r.actorKind),
    ...authorUserOf(r.actorId, r.actorName, r.actorHandle),
    tags: [
        { title: literal(r.kind) },
        ...(r.finishedAt === undefined
            ? [{ title: RUNNING, icon: 'clock' as const }]
            : r.ok === false
              ? [{ title: FAILED, icon: 'xMark' as const }]
              : []),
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
    value && typeof value === 'object'
        ? Object.entries(value as Record<string, unknown>).flatMap(([name, on]) => (on === true ? [name] : []))
        : []

/** The read mark a signed-in player's session carries; none from a store without a database. */
const markOf = (user: SessionUser | undefined) =>
    user?.firstSeen ? { firstSeen: user.firstSeen, ...(user.lastReadPostAt ? { lastReadPostAt: user.lastReadPostAt } : {}) } : undefined

export const installPosts = (group: PostGroup, deps: PostsDeps) => {
    const toPost = (p: Post) => toPostModel(p, deps.thumbnail)
    const { db } = deps
    let posts = db ? deps.posts : []
    const reload = async () => {
        if (db) posts = await loadPosts(db)
    }
    const userOf = async (session: string | undefined) => (session && deps.sessions ? deps.sessions.user(session) : undefined)
    const postOf = (name: string) => {
        const id = idOf('post', name)
        return id === undefined ? undefined : posts.find((p) => p.id === id)
    }
    const unreadFor = (user: SessionUser | undefined) => {
        const mark = markOf(user)
        return mark ? unreadPosts(posts, mark) : []
    }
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
                description: localized({
                    en: 'What admins, moderators and the server did, newest first.',
                    ja: '管理者・モデレーター・サーバーの操作履歴（新しい順）。',
                }),
                sections: [
                    {
                        title: '#NEWEST',
                        itemType: 'post',
                        items: rows.map(toActivityModel),
                        search: { value: { type: 'activity', rawOptions: {} } },
                    },
                ],
            }
        },
    }
    const specials = [...(deps.specials ?? []), logPost]
    const specialFor = (name: string) => specials.find((s) => s.name === name)

    group.infoHandler = async ({ session }) => {
        const user = await userOf(session)
        const pinned = posts.filter((p) => p.pinnedAt).sort((a, b) => b.pinnedAt!.getTime() - a.pinnedAt!.getTime())
        const unread = unreadFor(user)
        const newest = posts.filter((p) => !p.pinnedAt).slice(0, NEWEST_SIZE)
        const section = (title: string, items: Post[], icon?: 'pin' | 'bell') => ({
            title,
            ...(icon ? { icon } : {}),
            itemType: 'post' as const,
            items: items.map(toPost),
        })
        const admin = user ? specials.filter((s) => s.allowed(user)).map((s) => s.item()) : []
        return {
            ...(db && deps.may(user, 'posts.write') ? { creates: { post: true } } : {}),
            searches: readsLog(user) ? { activity: true } : {},
            sections: [
                ...(pinned.length ? [section('#PINNED', pinned, 'pin')] : []),
                ...(unread.length ? [section('#NOTIFICATION', unread, 'bell')] : []),
                ...(newest.length ? [{ ...section('#NEWEST', newest), search: { value: { type: 'newest', rawOptions: {} } } }] : []),
                ...(admin.length ? [{ title: { en: 'Admin' }, itemType: 'post' as const, items: admin }] : []),
            ],
            ...(deps.banner ? { banner: deps.banner } : {}),
        }
    }

    group.listHandler = async ({ session, search, page }) => {
        if (search.type === 'activity') {
            const user = await userOf(session)
            const visible = visibleKinds(user)
            const searches = readsLog(user) ? { activity: true } : {}
            if (visible?.length === 0) return { searches, pageCount: 1, items: [] }
            const groups = chosen(search.options.group).filter((g): g is ActivityGroup => g in ACTIVITY_GROUPS)
            const picked = groups.length ? groups.flatMap((g) => ACTIVITY_GROUPS[g] as readonly string[]) : undefined
            const kinds = picked && visible ? picked.filter((k) => visible.includes(k)) : (picked ?? visible)
            const who = typeof search.options.who === 'string' ? search.options.who.trim() : ''
            const filter = {
                ...(kinds ? { kinds } : {}),
                ...(who ? { actor: who } : {}),
                ...(search.options.failed === true ? { failedOnly: true } : {}),
            }
            const [rows, count] = await Promise.all([
                listActivity(db!, { ...filter, limit: PER_PAGE, offset: page * PER_PAGE }),
                countActivity(db!, filter),
            ])
            return { searches, pageCount: pageCount(count), items: rows.map(toActivityModel) }
        }
        const raw = search.type === 'quick' ? search.options.keywords : undefined
        const words = (typeof raw === 'string' ? raw : '').toLowerCase().split(/\s+/).filter(Boolean)
        const found = posts.filter((p) => words.every((w) => `${p.title}\n${p.body}`.toLowerCase().includes(w)))
        return {
            searches: {},
            pageCount: pageCount(found.length),
            items: found.slice(page * PER_PAGE, (page + 1) * PER_PAGE).map(toPost),
        }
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
            return {
                item,
                description: more.description ?? item.description,
                actions: more.actions ?? {},
                hasCommunity: false,
                leaderboards: [],
                sections: more.sections ?? [],
            }
        }
        const activityId = idOf('log', itemName)
        if (activityId !== undefined) {
            const user = await userOf(session)
            const visible = visibleKinds(user)
            const row = visible?.length === 0 ? undefined : await activityById(db!, activityId)
            if (!row || (visible && !visible.includes(row.kind))) return 404
            return {
                item: toActivityModel(row),
                description: activityDescription(row),
                actions: {},
                hasCommunity: false,
                leaderboards: [],
                sections: [],
            }
        }
        const post = postOf(itemName)
        if (!post) return 404
        const user = await userOf(session)
        // Reading it moves the player's mark up to it (never back).
        if (db && user?.firstSeen && !(user.lastReadPostAt && user.lastReadPostAt >= post.publishedAt))
            await markRead(db, user.id, post.publishedAt)
        const actions = deps.may(user, 'posts.write')
            ? { edit: editForm(post.title, post.body), ...(post.pinnedAt ? { unpin: true } : { pin: true }), delete: true }
            : {}
        return { item: toPost(post), description: post.body, actions, hasCommunity: false, leaderboards: [], sections: [] }
    }

    group.createHandler = async ({ session, value }) => {
        const user = await userOf(session)
        if (!user) return 401
        if (!db || !deps.may(user, 'posts.write')) return 404
        const title = typeof value.options.title === 'string' ? value.options.title.trim() : ''
        const body = typeof value.options.body === 'string' ? value.options.body : ''
        if (!title || title.length > TITLE_LIMIT || body.length > BODY_LIMIT) return 400
        const pin = value.options.pin === true
        const id = await createPost(db, { title, body, authorId: user.id, pin })
        await reload()
        const line = `${user.name}#${user.handle} posted ${postName(id)}: ${title}${pin ? ' (pinned)' : ''}`
        deps.log?.(line)
        deps.record?.({ actor: user, kind: 'post.create', target: postName(id), title: line, detail: { title, body } })
        return { ...done, shouldUpdateInfo: true, shouldNavigateToItem: postName(id) }
    }

    group.submitActionHandler = async ({ session, itemName, value }) => {
        const special = specialFor(itemName)
        if (special) {
            const user = await userOf(session)
            if (!user) return 401
            if (!special.allowed(user) || !special.submit) return 404
            return (await special.submit(user, value)) ?? { ...done, shouldUpdateItem: true }
        }
        const user = await userOf(session)
        if (!user) return 401
        const post = postOf(itemName)
        if (!db || !deps.may(user, 'posts.write') || !post) return 404
        const who = `${user.name}#${user.handle}`
        const note = (kind: ActivityEvent['kind'], line: string, detail?: Record<string, unknown>) => {
            deps.log?.(line)
            deps.record?.({ actor: user, kind, target: itemName, title: line, ...(detail ? { detail } : {}) })
        }
        if (value.type === 'delete') {
            await deletePost(db, post.id)
            await reload()
            const reason = typeof value.options.reason === 'string' ? value.options.reason.trim() : ''
            note('post.delete', `${who} deleted ${itemName}: ${post.title}`, {
                title: post.title,
                body: post.body,
                ...(reason ? { reason } : {}),
            })
            return { ...done, shouldRemoveItem: true }
        }
        if (value.type === 'edit') {
            const title = typeof value.options.title === 'string' ? value.options.title.trim() : ''
            const body = typeof value.options.body === 'string' ? value.options.body : ''
            if (title.length > TITLE_LIMIT || body.length > BODY_LIMIT) return 400
            const markAsNew = value.options.markAsNew === true
            await editPost(db, post.id, { ...(title ? { title } : {}), ...(body ? { body } : {}), markAsNew })
            note('post.update', `${who} edited ${itemName}${markAsNew ? ', marked as new' : ''}`, {
                ...(title && title !== post.title ? { before: post.title, after: title } : {}),
                ...(body ? { body } : {}),
            })
        } else if (value.type === 'pin' || value.type === 'unpin') {
            await setPinned(db, post.id, value.type === 'pin')
            note(value.type === 'pin' ? 'post.pin' : 'post.unpin', `${who} ${value.type === 'pin' ? 'pinned' : 'unpinned'} ${itemName}`)
        } else return 400
        await reload()
        return { ...done, shouldUpdateItem: true }
    }

    return {
        /** The Posts button, while there are posts or for those who may write one; signed in, with a badge of the player's unread ones. */
        button: (user: SessionUser | undefined) => {
            if (posts.length === 0 && !(db && deps.may(user, 'posts.write'))) return undefined
            const unread = unreadFor(user).length
            return { type: 'post' as const, title: '#POST', icon: 'post' as const, ...(unread ? { badgeCount: unread } : {}) }
        },
        /** The #LOG button, for those who may read the log. */
        logButton: (user: SessionUser | undefined) =>
            readsLog(user) ? { type: 'post' as const, title: '#LOG', icon: 'book' as const, itemName: LOG_POST } : undefined,
    }
}
