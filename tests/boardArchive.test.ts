import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { createActivity } from '../src/admin/activity.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { simaiConverter } from '../src/converter/index.js'
import { listActivity } from '../src/db/activity.js'
import { recordLevels } from '../src/db/levels.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

import { openDatabase } from '../src/db/database.js'
import { archiveBoard, boardActions, reopenBoard } from '../src/db/leaderboards.js'
import { settleBoards } from '../src/db/levels.js'
import { boardForPlay } from '../src/db/results.js'

const NOTES = { tap: 1, hold: 0, slide: 0, touch: 0, break: 0 }

/** A level `lv` with a board on notes `n` (rules `r`), and an admin. */
const setUp = async () => {
    const db = await migratedDatabase()
    await db.query(`insert into songs (song_key, folder_id) values ('s', 'f')`)
    await db.query(`insert into levels (name, song_key, slot, inote) values ('lv', 's', 4, 5)`)
    await db.query(`insert into players (id, handle, name) values ('admin', '1', 'Admin')`)
    const first = await db.transaction((tx) => boardForPlay(tx, 'lv', 'n', 'r', NOTES))
    const boards = async () =>
        (
            await db.query<{ id: string; epoch: number; archived: boolean; archived_by: string | null }>(
                'select id, epoch, archived, archived_by from leaderboards order by id',
            )
        ).map((b) => [Number(b.id), b.epoch, b.archived, b.archived_by])
    return { db, first, boards }
}

describe('force-archived boards', () => {
    it('archive the open board with who did it and why; a play then starts the same board one epoch higher', async () => {
        const { db, first, boards } = await setUp()
        assert.deepEqual(await boardActions(db, 'lv'), { archive: first })
        assert.equal(await archiveBoard(db, { levelName: 'lv', by: 'admin', reason: 'leaked chart' }), first)
        assert.equal(await archiveBoard(db, { levelName: 'lv', by: 'admin' }), undefined, 'none open')
        const [reason] = await db.query<{ archive_reason: string }>('select archive_reason from leaderboards where id = $1', [first])
        assert.equal(reason!.archive_reason, 'leaked chart')
        assert.deepEqual(await boardActions(db, 'lv'), { reopen: first })
        const next = await db.transaction((tx) => boardForPlay(tx, 'lv', 'n', 'r', NOTES))
        assert.notEqual(next, first)
        assert.deepEqual(await boards(), [
            [first, 0, true, 'admin'],
            [next, 1, false, null],
        ])
        await db.close()
    })
    it('are never reopened by settling boards, which still reopens the boards it archived itself', async () => {
        const { db, first, boards } = await setUp()
        await archiveBoard(db, { levelName: 'lv', by: 'admin' })
        await db.transaction((tx) => settleBoards(tx, [{ name: 'lv', notes_hash: 'n' }], 'r'))
        assert.deepEqual(await boards(), [[first, 0, true, 'admin']], 'the same notes: not reopened')
        const next = await db.transaction((tx) => boardForPlay(tx, 'lv', 'n', 'r', NOTES))
        await db.transaction((tx) => settleBoards(tx, [{ name: 'lv', notes_hash: 'm' }], 'r'))
        await db.transaction((tx) => settleBoards(tx, [{ name: 'lv', notes_hash: 'n' }], 'r'))
        assert.deepEqual(
            await boards(),
            [
                [first, 0, true, 'admin'],
                [next, 1, false, null],
            ],
            'epoch 1, archived by the notes changing, reopens when they change back',
        )
        await db.close()
    })
    it('reopen while no newer board is open, and not after', async () => {
        const { db, first } = await setUp()
        await archiveBoard(db, { levelName: 'lv', by: 'admin' })
        assert.equal(await reopenBoard(db, 'lv'), first)
        assert.deepEqual(await boardActions(db, 'lv'), { archive: first })
        await archiveBoard(db, { levelName: 'lv', by: 'admin' })
        await db.transaction((tx) => boardForPlay(tx, 'lv', 'n', 'r', NOTES))
        assert.equal(await reopenBoard(db, 'lv'), undefined, 'a newer board is open')
        await db.close()
    })
    it('offer nothing on a level without a board', async () => {
        const { db } = await setUp()
        await db.query(`insert into levels (name, song_key, slot, inote) values ('empty', 's', 3, 4)`)
        assert.deepEqual(await boardActions(db, 'empty'), {})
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

describe('Archive Board and Reopen Board on a level', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let admin: string
    let mod: string
    let level: string

    before(async () => {
        const sample = await ingestSample()
        db = await migratedDatabase()
        await recordLevels(db, sample.catalog)
        const sessions = new DbSessions(db)
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        mod = (await sessions.create(profile('b'.repeat(64), 'mod'))).session
        await db.query(`update players set roles = array['admin'] where handle = 'admin'`)
        await db.query(`update players set roles = array['moderator'] where handle = 'mod'`)
        const chart = sample.catalog.songs.flatMap((x) => x.charts).find((c) => c.notesHash && !c.unbuildable)!
        level = chart.name
        await db.transaction((tx) => boardForPlay(tx, level, chart.notesHash!, 'r', NOTES))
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
            activity: createActivity(db),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const request = (path: string, session: string, body?: string) =>
        fetch(`${base()}${path}`, {
            ...(body ? { method: 'POST', body } : {}),
            headers: { 'sonolus-session': session, ...(body ? { 'content-type': 'application/json' } : {}) },
        })
    const actions = async (session: string) =>
        ((await (await request(`/sonolus/levels/${level}`, session)).json()) as { actions: { type: string }[] }).actions.map((a) => a.type)
    const act = (values: string, session = admin) => request(`/sonolus/levels/${level}/submit`, session, JSON.stringify({ values }))

    it('offers Archive Board to admins on a level with an open board, and Reopen Board after; nothing to moderators', async () => {
        assert.ok((await actions(admin)).includes('archiveBoard'))
        assert.ok(!(await actions(admin)).includes('reopenBoard'))
        assert.deepEqual(await actions(mod), [])
        assert.equal((await act('type=archiveBoard', mod)).status, 404)
        assert.equal((await act('type=archiveBoard&reason=leaked')).status, 200)
        assert.ok((await actions(admin)).includes('reopenBoard'))
        assert.ok(!(await actions(admin)).includes('archiveBoard'))
        assert.equal((await act('type=archiveBoard')).status, 400, 'none open')
        assert.equal((await act('type=reopenBoard')).status, 200)
        assert.ok((await actions(admin)).includes('archiveBoard'))
        const rows = await listActivity(db, { kinds: ['board.archive', 'board.reopen'], limit: 10 })
        assert.deepEqual(
            rows.map((r) => [r.kind, r.target, r.detail.reason ?? null]),
            [
                ['board.reopen', level, null],
                ['board.archive', level, 'leaked'],
            ],
        )
        // The level's name as players see it, kept for the log even if the level goes.
        assert.ok(
            rows.every((r) => typeof r.detail.levelLabel === 'string' && / \(\w/.test(r.detail.levelLabel)),
            JSON.stringify(rows[0]?.detail),
        )
    })
})
