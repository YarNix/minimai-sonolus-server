import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { Maintenance } from '../src/admin/maintenance.js'
import { ADMIN_POST } from '../src/admin/sonolus.js'
import { simaiConverter } from '../src/converter/index.js'
import { type Database } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { markRead, unreadPosts } from '../src/db/posts.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

const profile = (id: string, handle: string) =>
    ({
        id,
        handle,
        name: handle,
        avatarType: '',
        avatarForegroundType: '',
        avatarForegroundColor: '',
        avatarBackgroundType: '',
        avatarBackgroundColor: '',
        bannerType: '',
        aboutMe: '',
        favorites: [],
    }) as unknown as ServiceUserProfile

const sample = await ingestSample()

describe('unread posts', () => {
    const at = (minutes: number) => new Date(Date.parse('2026-12-14T00:00:00Z') + minutes * 60_000)
    const posts = [
        { id: 1, publishedAt: at(0), pinnedAt: at(0) },
        { id: 2, publishedAt: at(10) },
        { id: 3, publishedAt: at(20) },
    ]
    const ids = (mark: Parameters<typeof unreadPosts>[1]) => unreadPosts(posts, mark).map((p) => p.id)
    it('before any read: those published after the first sign-in, and every pinned one', () => {
        assert.deepEqual(ids({ firstSeen: at(15) }), [3, 1])
        assert.deepEqual(ids({ firstSeen: at(30) }), [1])
    })
    it('after a read: those published after the post last read, pinned or not', () => {
        assert.deepEqual(ids({ firstSeen: at(-60), lastReadPostAt: at(10) }), [3])
        assert.deepEqual(ids({ firstSeen: at(-60), lastReadPostAt: at(20) }), [])
    })
    it('moves the mark up to a post read, never back', async () => {
        const db = await migratedDatabase()
        await db.query(`insert into players (id, handle, name, first_seen) values ('p', 'p', 'p', $1)`, [at(5).toISOString()])
        const mark = async () =>
            (await db.query<{ last_read_post_at: Date | null }>(`select last_read_post_at from players where id = 'p'`))[0]!
                .last_read_post_at
        await markRead(db, 'p', at(0))
        assert.equal((await mark())?.toISOString(), at(5).toISOString(), 'an older post: the first sign-in still counts')
        await markRead(db, 'p', at(20))
        await markRead(db, 'p', at(10))
        assert.equal((await mark())?.toISOString(), at(20).toISOString())
        await db.close()
    })
})

describe('posts in the app', () => {
    let db: Database
    let base: () => string
    let close: () => void
    let sessions: DbSessions
    const ADMIN = 'a'.repeat(64)
    const MOD = 'b'.repeat(64)
    let admin: string
    let mod: string

    before(async () => {
        db = await migratedDatabase()
        await recordLevels(db, sample.catalog)
        sessions = new DbSessions(db)
        admin = (await sessions.create(profile(ADMIN, 'admin'))).session
        mod = (await sessions.create(profile(MOD, 'mod'))).session
        await db.query(`update players set roles = array['admin'] where id = $1`, [ADMIN])
        await db.query(`update players set roles = array['moderator'] where id = $1`, [MOD])
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: sample.catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions,
                adminIds: new Set(),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: () => undefined,
            },
            hiddenSongs: new Set(),
            posts: [],
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    type Button = { type: string; title?: string; icon?: string; itemName?: string; badgeCount?: number }
    type Item = {
        name: string
        title: string
        author: string
        authorUser?: { name: string; title: string; handle?: string; tags: unknown[]; source?: string }
        tags: { title: string }[]
        thumbnail?: { hash: string; url: string }
    }
    type Section = { title: string; icon?: string; items: Item[]; searchValues?: string }
    type Form = { type: string; options: { query: string; def?: unknown; required?: boolean }[] }
    const request = (path: string, session?: string, init: { method?: string; body?: string } = {}) =>
        fetch(`${base()}${path}`, {
            ...init,
            headers: { ...(session ? { 'sonolus-session': session } : {}), ...(init.body ? { 'content-type': 'application/json' } : {}) },
        })
    const get = async <T>(path: string, session?: string) => {
        const response = await request(path, session)
        assert.equal(response.status, 200, path)
        return (await response.json()) as T
    }
    const postsButton = async (session?: string) =>
        (await get<{ buttons: Button[] }>('/sonolus/info', session)).buttons.find((b) => b.type === 'post' && !b.itemName)
    const info = (session?: string) => get<{ creates?: Form[]; searches: Form[]; sections: Section[] }>('/sonolus/posts/info', session)
    const outline = async (session?: string) => (await info(session)).sections.map((s) => [s.title, s.items.map((i) => i.title)])
    const create = async (values: Record<string, string>, session = admin) => {
        const response = await request('/sonolus/posts/create', session, {
            method: 'POST',
            body: JSON.stringify({ values: new URLSearchParams({ type: 'post', ...values }).toString() }),
        })
        return {
            status: response.status,
            body:
                response.status === 200
                    ? ((await response.json()) as { shouldNavigateToItem?: string; shouldUpdateInfo?: boolean })
                    : undefined,
        }
    }
    const act = (post: string, values: Record<string, string>, session = admin) =>
        request(`/sonolus/posts/${post}/submit`, session, {
            method: 'POST',
            body: JSON.stringify({ values: new URLSearchParams(values).toString() }),
        })
    const open = (post: string, session?: string) =>
        get<{ item: Item; description: string; actions: Form[] }>(`/sonolus/posts/${post}`, session)
    const badge = async (session?: string) => (await postsButton(session))?.badgeCount
    const names: Record<string, string> = {}
    let reader: string

    it('shows the Posts button with no posts only to those who may write one', async () => {
        assert.deepEqual([(await postsButton(admin))?.title, (await postsButton(admin))?.badgeCount], ['#POST', undefined])
        assert.equal(await postsButton(), undefined)
    })
    it('lets an admin create a post, opening it, and the author gets no badge for it', async () => {
        assert.deepEqual(
            (await info(admin)).creates?.map((c) => [c.type, c.options.map((o) => o.query)]),
            [['post', ['title', 'body', 'pin']]],
        )
        const created = await create({ title: 'Welcome', body: 'What this server is.', pin: '1' })
        assert.equal(created.status, 200)
        assert.match(created.body!.shouldNavigateToItem!, /^post-\d+$/)
        assert.equal(created.body!.shouldUpdateInfo, true)
        names.welcome = created.body!.shouldNavigateToItem!
        for (const title of ['Two', 'Three']) names[title] = (await create({ title, body: `Post ${title}.` })).body!.shouldNavigateToItem!
        const button = await postsButton(admin)
        assert.deepEqual([button?.title, button?.icon, button?.badgeCount], ['#POST', 'post', undefined])
        const welcome = await open(names.welcome)
        assert.deepEqual(
            [welcome.item.title, welcome.item.author, welcome.item.tags, welcome.description],
            ['Welcome', 'admin#admin', [{ title: '#PINNED' }], 'What this server is.'],
        )
        // Its author links to the admin's profile.
        const { source: _, ...authorUser } = welcome.item.authorUser ?? {}
        assert.deepEqual(authorUser, { name: ADMIN, title: 'admin#admin', handle: 'admin', tags: [] })
        // No post has an image of its own: each shows the server's, the engine's thumbnail.
        const engine = (await get<{ items: Item[] }>('/sonolus/engines/list')).items[0]!
        assert.ok(engine.thumbnail)
        assert.deepEqual(welcome.item.thumbnail, engine.thumbnail)
        const announced = (await info(admin)).sections.filter((s) => s.title !== 'Admin').flatMap((s) => s.items)
        assert.ok(announced.length > 0)
        assert.deepEqual(
            announced.filter((i) => !i.thumbnail).map((i) => i.title),
            [],
        )
        assert.equal((await create({ title: '', body: 'no title' })).status, 400)
        assert.equal((await create({ title: 'x'.repeat(101) })).status, 400)
    })
    it('gives a new player the pinned post as unread, not the older ones; nothing signed out', async () => {
        reader = (await sessions.create(profile('c'.repeat(64), 'reader'))).session
        assert.equal(await badge(reader), 1)
        assert.equal(await badge(), undefined)
        assert.deepEqual(await outline(reader), [
            ['#PINNED', ['Welcome']],
            ['#NOTIFICATION', ['Welcome']],
            ['#NEWEST', ['Three', 'Two']],
        ])
        assert.deepEqual(await outline(), [
            ['#PINNED', ['Welcome']],
            ['#NEWEST', ['Three', 'Two']],
        ])
        assert.equal((await info()).creates, undefined, 'no #CREATE signed out')
        assert.equal(await badge(reader), 1, 'opening the page reads nothing')
    })
    it('counts a new post as unread, and reading moves the mark up to it, never back', async () => {
        names.Four = (await create({ title: 'Four' })).body!.shouldNavigateToItem!
        assert.equal(await badge(reader), 2)
        assert.deepEqual((await outline(reader))[1], ['#NOTIFICATION', ['Four', 'Welcome']])
        await open(names.Four, reader)
        assert.equal(await badge(reader), undefined, 'read up to Four: the pinned post too')
        names.Five = (await create({ title: 'Five' })).body!.shouldNavigateToItem!
        await open(names.welcome!, reader)
        assert.equal(await badge(reader), 1, 'reading an old pinned post brings nothing back, and leaves Five unread')
    })
    it('keeps a post read after an edit, unless the admin marks it as new', async () => {
        await open(names.Five!, reader)
        const edit = (await open(names.Five!, admin)).actions.find((a) => a.type === 'edit')!
        assert.deepEqual(
            edit.options.map((o) => [o.query, o.def]),
            [
                ['title', 'Five'],
                ['body', ''],
                ['markAsNew', false],
            ],
        )
        assert.equal((await act(names.Five!, { type: 'edit', title: 'Five, fixed', body: '' })).status, 200)
        assert.equal(await badge(reader), undefined)
        const fixed = await open(names.Five!)
        assert.deepEqual([fixed.item.title, fixed.description], ['Five, fixed', ''])
        assert.equal((await act(names.Five!, { type: 'edit', title: '', body: 'More.', markAsNew: '1' })).status, 200)
        assert.equal(await badge(reader), 1, 'unread again, though its reader had read it last')
        const marked = await open(names.Five!)
        assert.deepEqual([marked.item.title, marked.description], ['Five, fixed', 'More.'], 'a blank title keeps it')
        assert.deepEqual((await outline())[1]![1]!.slice(0, 1), ['Five, fixed'], 'at the top of #NEWEST')
    })
    it('pins and unpins, and deletes for good', async () => {
        assert.deepEqual(
            (await open(names.Two!, admin)).actions.map((a) => a.type),
            ['edit', 'pin', 'delete'],
        )
        assert.equal((await act(names.Two!, { type: 'pin' })).status, 200)
        assert.deepEqual((await outline())[0], ['#PINNED', ['Two', 'Welcome']], 'the latest pinned first')
        assert.equal((await act(names.Two!, { type: 'unpin' })).status, 200)
        assert.equal((await act(names.Five!, { type: 'delete', reason: 'wrong post' })).status, 200)
        assert.equal((await request(`/sonolus/posts/${names.Five!}`)).status, 404)
        assert.equal(await badge(reader), undefined)
        assert.ok(!(await get<{ items: Item[] }>('/sonolus/posts/list?type=newest')).items.some((i) => i.name === names.Five))
    })
    it('lists every post newest first in its "more", pinned ones too, 20 a page, and finds them by keyword', async () => {
        const newest = (await info()).sections.find((s) => s.title === '#NEWEST')!
        assert.equal(newest.searchValues, 'type=newest')
        for (let i = 0; i < 6; i++) await create({ title: `Extra ${i}` })
        assert.equal((await info()).sections.find((s) => s.title === '#NEWEST')!.items.length, 5)
        const list = await get<{ pageCount: number; items: Item[] }>('/sonolus/posts/list?type=newest')
        assert.equal(list.items.at(-1)!.title, 'Welcome')
        assert.equal(list.pageCount, 1)
        assert.deepEqual(
            (await get<{ items: Item[] }>('/sonolus/posts/list?type=quick&keywords=EXTRA 5')).items.map((i) => i.title),
            ['Extra 5'],
        )
    })
    it('gives moderators and players no #CREATE and a 404 on every post action', async () => {
        for (const session of [mod, reader]) {
            assert.equal((await info(session)).creates, undefined)
            assert.equal((await create({ title: 'nope' }, session)).status, 404)
            assert.deepEqual((await open(names.Two!, session)).actions, [])
            for (const type of ['edit', 'pin', 'delete']) assert.equal((await act(names.Two!, { type }, session)).status, 404, type)
        }
        assert.equal((await create({ title: 'nope' }, '')).status, 401)
    })
    it('keeps the server post for admins: its own button, and the Admin section', async () => {
        const server = (await get<{ buttons: Button[] }>('/sonolus/info', admin)).buttons.find((b) => b.itemName === ADMIN_POST)
        assert.deepEqual([server?.title, server?.icon], ['#SERVER', 'customServer'])
        assert.equal((await open(ADMIN_POST, admin)).item.name, ADMIN_POST)
        assert.ok((await info(admin)).sections.some((s) => s.items.some((i) => i.name === ADMIN_POST)))
        assert.ok(!(await info(reader)).sections.some((s) => s.items.some((i) => i.name === ADMIN_POST)))
        assert.equal((await request(`/sonolus/posts/${ADMIN_POST}`, reader)).status, 404)
    })
})
