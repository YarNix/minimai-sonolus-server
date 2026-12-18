// Announcements: written by admins, read by every player. A player's unread posts are those published after the
// latest one they read (`players.last_read_post_at`); before any read, those after their first sign-in, and the pinned.
import type { Database, Queryable } from './database.js'

export type Post = {
    id: number
    title: string
    body: string
    authorId?: string
    authorName?: string
    authorHandle?: string
    publishedAt: Date
    updatedAt: Date
    pinnedAt?: Date
}

type PostRow = {
    id: string | number
    title: string
    body: string
    author_id: string | null
    author_name: string | null
    author_handle: string | null
    published_at: Date | string
    updated_at: Date | string
    pinned_at: Date | string | null
}

const toPost = (r: PostRow): Post => ({
    id: Number(r.id),
    title: r.title,
    body: r.body,
    ...(r.author_id === null ? {} : { authorId: r.author_id }),
    ...(r.author_name === null ? {} : { authorName: r.author_name }),
    ...(r.author_handle === null ? {} : { authorHandle: r.author_handle }),
    publishedAt: new Date(r.published_at),
    updatedAt: new Date(r.updated_at),
    ...(r.pinned_at === null ? {} : { pinnedAt: new Date(r.pinned_at) }),
})

/** Every post, newest first. */
export const loadPosts = async (db: Queryable) =>
    (
        await db.query<PostRow>(
            `select t.id, t.title, t.body, t.author_id, p.name as author_name, p.handle as author_handle, t.published_at, t.updated_at, t.pinned_at
               from posts t left join players p on p.id = t.author_id
              order by t.published_at desc, t.id desc`,
        )
    ).map(toPost)

/** Writes a post, published now (pinned too with `pin`), and marks it read for its author. Returns its id. */
export const createPost = (db: Database, p: { title: string; body: string; authorId: string; pin: boolean }) =>
    db.transaction(async (tx) => {
        const rows = await tx.query<{ id: string | number; published_at: Date | string }>(
            `insert into posts (title, body, author_id, pinned_at) values ($1, $2, $3, case when $4 then now() end) returning id, published_at`,
            [p.title, p.body, p.authorId, p.pin],
        )
        await markRead(tx, p.authorId, new Date(rows[0]!.published_at))
        return Number(rows[0]!.id)
    })

/** Changes a post's title or body (those given), and with `markAsNew` publishes it again now. False when it is gone. */
export const editPost = async (db: Queryable, id: number, e: { title?: string; body?: string; markAsNew?: boolean }) =>
    (
        await db.query(
            `update posts set title = coalesce($2, title), body = coalesce($3, body), updated_at = now(),
                 published_at = case when $4 then now() else published_at end
              where id = $1 returning 1`,
            [id, e.title ?? null, e.body ?? null, e.markAsNew ?? false],
        )
    ).length > 0

export const setPinned = async (db: Queryable, id: number, pinned: boolean) =>
    (await db.query(`update posts set pinned_at = case when $2 then now() end where id = $1 returning 1`, [id, pinned])).length > 0

/** Deletes a post for good; returns its title and body, undefined when it was gone. */
export const deletePost = async (db: Queryable, id: number) =>
    (await db.query<{ title: string; body: string }>('delete from posts where id = $1 returning title, body', [id]))[0]

/**
 * Moves the player's read mark up to a post's publish time; never back, nor before their first sign-in. A first read
 * sets it even for an older post, so the pinned posts stop counting as unread.
 */
export const markRead = async (db: Queryable, playerId: string, publishedAt: Date) => {
    await db.query(
        `update players set last_read_post_at = greatest(coalesce(last_read_post_at, first_seen), $2)
          where id = $1 and (last_read_post_at is null or $2 > last_read_post_at)`,
        [playerId, publishedAt.toISOString()],
    )
}

/** Where a player is in the posts: their first sign-in, and the publish time of the latest post they read. */
export type ReadMark = { firstSeen: Date; lastReadPostAt?: Date }

/**
 * A player's unread posts, newest first: those published after the post they read last; before any read, those
 * published after their first sign-in, and every pinned post.
 */
export const unreadPosts = <P extends Pick<Post, 'publishedAt' | 'pinnedAt'>>(posts: readonly P[], mark: ReadMark) => {
    const since = (mark.lastReadPostAt ?? mark.firstSeen).getTime()
    return posts
        .filter((p) => p.publishedAt.getTime() > since || (mark.lastReadPostAt === undefined && p.pinnedAt !== undefined))
        .sort((a, b) => b.publishedAt.getTime() - a.publishedAt.getTime())
}
