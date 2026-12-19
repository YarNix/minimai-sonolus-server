import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { createActivity } from '../src/admin/activity.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { STATUS_POST, type StatusDeps, createStatus, statusLines } from '../src/admin/status.js'
import { simaiConverter } from '../src/converter/index.js'
import { listActivity } from '../src/db/activity.js'
import { type Database } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { loadMigrations } from '../src/db/migrations.js'
import { saveResources, setBucketObject } from '../src/db/resources.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

const MB = 1024 * 1024
const GB = 1024 * MB

/** A status over a fresh database with one level data file in the bucket, every check passing unless told otherwise. */
const setUp = async (o: Partial<StatusDeps> = {}) => {
    const db = await migratedDatabase()
    await saveResources(db, [{ kind: 'level_data', key: 'k1', size: 2 * MB, sha1: 's' }])
    await setBucketObject(db, 'k1', 'level/data/k1')
    let now = Date.parse('2026-12-14T00:00:00Z')
    const heads: string[] = []
    const activity = createActivity(db)
    const deps: StatusDeps = {
        db,
        bucket: { publicUrl: 'https://files.example', store: new MemoryStore() },
        head: async (url) => (heads.push(url), true),
        catalog: () => ({ songs: 3, levels: 9, unbuildable: 1, hidden: 1 }),
        disks: [],
        limits: { databaseBytes: 500 * MB, bucketBytes: 10 * GB },
        activity,
        now: () => now,
        version: 'abc1234',
        ...o,
    }
    return { db, status: createStatus(deps), heads, advance: (ms: number) => (now += ms) }
}

describe('server status', () => {
    it('reports the server, the database and the bucket, OK while everything answers within its limits', async () => {
        const { db, status, heads } = await setUp()
        const r = await status.report()
        assert.equal(r.state, 'ok')
        assert.equal(r.server.version, 'abc1234')
        assert.ok(r.database!.sizeBytes > 0)
        assert.ok(r.database!.latencyMs >= 0)
        const last = (await loadMigrations()).at(-1)!
        assert.equal(r.database!.lastMigration, `${last.version}_${last.name}`)
        assert.deepEqual(r.bucket!.byKind, [{ kind: 'level_data', files: 1, bytes: 2 * MB }])
        assert.deepEqual(heads, ['https://files.example/level/data/k1'])
        assert.equal(r.bucket!.writable, true)
        const lines = statusLines(r).join('\n')
        assert.match(lines, /abc1234/)
        assert.match(lines, /level_data: 1 files, 2\.0 MB/)
        await db.close()
    })
    it('warns over 80% of a limit, and is down when the database or the bucket fails', async () => {
        const warn = await setUp({ limits: { databaseBytes: 1, bucketBytes: 10 * GB } })
        const w = await warn.status.report()
        assert.equal(w.state, 'warning')
        assert.ok(w.problems.some((p) => /database/i.test(p)))
        await warn.db.close()
        const full = await setUp({ limits: { databaseBytes: 500 * MB, bucketBytes: 2 * MB } })
        assert.equal((await full.status.report()).state, 'warning')
        await full.db.close()
        const down = await setUp({ head: async () => false })
        const d = await down.status.report()
        assert.equal(d.state, 'down')
        assert.ok(d.problems.some((p) => /bucket/i.test(p)))
        await down.db.close()
    })
    it('keeps a report 5 minutes, and checks again when asked', async () => {
        const { db, status, heads, advance } = await setUp()
        await status.report()
        await status.report()
        assert.equal(heads.length, 1)
        advance(5 * 60_000 + 1)
        await status.report()
        assert.equal(heads.length, 2)
        await status.report({ force: true })
        assert.equal(heads.length, 3)
        await db.close()
    })
    it('writes one health.change row per change of state, not one per check', async () => {
        let up = true
        const { db, status } = await setUp({ head: async () => up })
        await status.report()
        up = false
        await status.report({ force: true })
        await status.report({ force: true })
        up = true
        await status.report({ force: true })
        const rows = await listActivity(db, { kinds: ['health.change'], limit: 10 })
        assert.deepEqual(
            rows.map((r) => [r.title, r.ok, r.detail.before, r.detail.after]),
            [
                ['Health: Down → OK', true, 'down', 'ok'],
                ['Health: OK → Down', false, 'ok', 'down'],
            ],
        )
        await db.close()
    })
})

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

/** The commit the server says it runs: what a deploy waits for in /healthz. */
const COMMIT = '0123456789abcdef0123456789abcdef01234567'

describe('the status post and /healthz', () => {
    let db: Database
    let base: () => string
    let close: () => void
    let admin: string
    let mod: string
    let player: string
    let healthy = true

    before(async () => {
        const sample = await ingestSample()
        db = await migratedDatabase()
        await recordLevels(db, sample.catalog)
        // A file copied to the bucket, for the bucket check to ask for.
        await saveResources(db, [{ kind: 'level_data', key: 'k1', size: 1, sha1: 's' }])
        await setBucketObject(db, 'k1', 'level/data/k1')
        const sessions = new DbSessions(db)
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        mod = (await sessions.create(profile('b'.repeat(64), 'mod'))).session
        player = (await sessions.create(profile('c'.repeat(64), 'player'))).session
        await db.query(`update players set roles = array['admin'] where handle = 'admin'`)
        await db.query(`update players set roles = array['moderator'] where handle = 'mod'`)
        const status = createStatus({
            db,
            head: async () => healthy,
            catalog: () => ({ songs: 1, levels: 1, unbuildable: 0, hidden: 0 }),
            disks: [],
            limits: { databaseBytes: 500 * MB, bucketBytes: 10 * GB },
            bucket: { publicUrl: 'https://files.example', store: new MemoryStore() },
        })
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: sample.catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            commit: COMMIT,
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
            status,
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const request = (path: string, session?: string, body?: string) =>
        fetch(`${base()}${path}`, {
            ...(body ? { method: 'POST', body } : {}),
            headers: { ...(session ? { 'sonolus-session': session } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        })

    it('shows the status post to moderators and admins from the #STATUS button, with Check now for admins only', async () => {
        const seen = (await (await request(`/sonolus/posts/${STATUS_POST}`, mod)).json()) as {
            item: { title: string; tags: { title: string }[] }
            description: string
            actions: { type: string }[]
        }
        assert.deepEqual([seen.item.title, seen.item.tags[0]?.title, seen.actions], ['#STATUS', 'OK', []])
        assert.match(seen.description, /#SERVER/)
        const asAdmin = (await (await request(`/sonolus/posts/${STATUS_POST}`, admin)).json()) as { actions: { type: string }[] }
        assert.deepEqual(
            asAdmin.actions.map((a) => a.type),
            ['refresh'],
        )
        assert.equal((await request(`/sonolus/posts/${STATUS_POST}`, player)).status, 404)
        assert.equal((await request(`/sonolus/posts/${STATUS_POST}/submit`, mod, JSON.stringify({ values: 'type=refresh' }))).status, 404)
        assert.equal((await request(`/sonolus/posts/${STATUS_POST}/submit`, admin, JSON.stringify({ values: 'type=refresh' }))).status, 200)
        // It opens from its own home button, not from the post list.
        type Button = { title?: string; icon?: string; itemName?: string }
        const buttons = async (session: string) =>
            ((await (await request('/sonolus/info', session)).json()) as { buttons: Button[] }).buttons
        const button = (await buttons(mod)).find((b) => b.itemName === STATUS_POST)
        assert.deepEqual([button?.title, button?.icon], ['#STATUS', 'heart'])
        assert.equal(
            (await buttons(player)).find((b) => b.itemName === STATUS_POST),
            undefined,
        )
        const info = (await (await request('/sonolus/posts/info', mod)).json()) as { sections: { items: { name: string }[] }[] }
        assert.ok(!info.sections.some((s) => s.items.some((i) => i.name === STATUS_POST)))
    })
    it('answers /healthz 200 while up, and 503 when down, with the running commit and no other details', async () => {
        const up = await request('/healthz')
        assert.equal(up.status, 200)
        assert.deepEqual(await up.json(), { ok: true, commit: COMMIT })
        healthy = false
        await request(`/sonolus/posts/${STATUS_POST}/submit`, admin, JSON.stringify({ values: 'type=refresh' }))
        const down = await request('/healthz')
        assert.equal(down.status, 503)
        assert.deepEqual(await down.json(), { ok: false, commit: COMMIT })
        healthy = true
    })
})
