import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { after, before, describe, it } from 'node:test'
import { gunzipSync, gzipSync } from 'node:zlib'

import type { LevelItem, ServiceUserProfile } from '@sonolus/core'

import { Maintenance } from '../src/admin/maintenance.js'
import type { Catalog } from '../src/catalog/schema.js'
import { simaiConverter } from '../src/converter/index.js'
import { isScoredArchetype, notesHash, SCORE_RULES_VERSION } from 'sonolus-minimai-engine'
import { openDatabase } from '../src/db/database.js'
import { boardsOf, openBoard, recordLevels } from '../src/db/levels.js'
import { migrate } from '../src/db/migrations.js'
import { loadLevelOverrides } from '../src/db/overrides.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { dataKey, objectName } from '../src/files/keys.js'
import { ResourceIndex } from '../src/files/route.js'
import { readAll } from '../src/files/sources.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample } from './support.js'

const sha1 = (body: Buffer) => createHash('sha1').update(body).digest('hex')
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
/** The sample catalog with one level that doesn't build. */
const catalog: Catalog = structuredClone(sample.catalog)
const song = catalog.songs.find((s) => s.songKey.startsWith('plain-song'))!
const chart = song.charts[0]!
const broken = catalog.songs.find((s) => s.songKey.startsWith('ogu'))!.charts.at(-1)!
broken.unbuildable = 'unknown archetype'
delete broken.notes
delete broken.notesHash

type Level = { bgmOffset: number; entities: { archetype: string; data?: { name: string; value?: number }[] }[] }
type Tagged = { name: string }

describe('admins replacing level data', () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let admin: string
    let player: string
    const logged: string[] = []
    /** Drive's data of the level, as served. */
    let drive: Buffer
    const store = sample.store
    const read = async (key: string) => {
        const stored = await store.get(objectName('level_data', key))
        return stored ? readAll(stored.stream) : undefined
    }

    before(async () => {
        db = await openDatabase('pglite:memory')
        await migrate(db)
        await recordLevels(db, catalog)
        const sessions = new DbSessions(db)
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        player = (await sessions.create(profile('b'.repeat(64), 'player'))).session
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog,
            store,
            builders: createBuilders(sample.sources, simaiConverter),
            resources: new ResourceIndex(),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions,
                adminIds: new Set(['a'.repeat(64)]),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: (l) => logged.push(l),
            },
            levelOverrides: await loadLevelOverrides(db, read),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
        drive = Buffer.from(await (await fetch(`${base()}${(await details(chart.name)).item.data.url}`)).arrayBuffer())
        // A board of Drive's notes, with a score on it.
        await db.query('insert into leaderboards (level_name, notes_hash, score_rules, notes) values ($1, $2, $3, $4)', [
            chart.name,
            chart.notesHash,
            SCORE_RULES_VERSION,
            JSON.stringify(chart.notes),
        ])
    })
    after(async () => (close(), await db.close()))

    const headers = (session?: string): Record<string, string> => (session ? { 'sonolus-session': session } : {})
    const request = (path: string, session?: string) => fetch(`${base()}${path}`, { headers: headers(session) })
    const details = async (level: string, session = admin) =>
        (await (await request(`/sonolus/levels/${level}`, session)).json()) as { item: LevelItem }
    const submit = (level: string, values: string) =>
        fetch(`${base()}/sonolus/levels/${level}/submit`, {
            method: 'POST',
            headers: { ...headers(admin), 'content-type': 'application/json' },
            body: JSON.stringify({ values: `type=edit${values}` }),
        })
    /** Submits level data ('' reverts it), uploads it when asked, and returns the statuses. */
    const editData = async (level: string, data: Buffer | '') => {
        const response = await submit(level, `&data=${data === '' ? '' : sha1(data)}`)
        if (response.status !== 200) return [response.status]
        const { key, hashes } = (await response.json()) as { key: string; hashes: string[] }
        if (hashes.length === 0) return [200]
        assert.deepEqual(hashes, [sha1(data as Buffer)])
        const form = new FormData()
        form.append('files', new Blob([new Uint8Array(data as Buffer)]), sha1(data as Buffer))
        return [
            200,
            (
                await fetch(`${base()}/sonolus/levels/${level}/upload`, {
                    method: 'POST',
                    headers: { ...headers(admin), 'sonolus-upload-key': key },
                    body: form,
                })
            ).status,
        ]
    }
    const urlKey = (url: string | null | undefined) => url?.split('/').pop()
    /** Drive's level data, changed by `change`. */
    const changed = (change: (level: Level) => void) => {
        const level = JSON.parse(gunzipSync(drive).toString('utf8')) as Level
        change(level)
        return level
    }
    /** A play submitted on this level item (the app sends it without URLs); only the status matters here. */
    const submitPlay = async (level: LevelItem) =>
        (
            await fetch(`${base()}/sonolus/levels/result/submit`, {
                method: 'POST',
                headers: { ...headers(player), 'content-type': 'application/json' },
                body: JSON.stringify({
                    replay: {
                        name: 'local-1',
                        version: 1,
                        title: '',
                        subtitle: '',
                        author: '',
                        tags: [],
                        level,
                        data: { hash: 'a'.repeat(40), url: '' },
                        configuration: { hash: 'b'.repeat(40), url: '' },
                    },
                    values: 'type=replay',
                }),
            })
        ).status

    it('serves uploaded data with the same notes, on the same board', async () => {
        const data = gzipSync(JSON.stringify(changed((l) => (l.bgmOffset += 0.05))))
        assert.deepEqual(await editData(chart.name, data), [200, 200])
        const { item } = await details(chart.name)
        assert.equal(urlKey(item.data.url), sha1(data))
        const served = Buffer.from(await (await request(item.data.url!)).arrayBuffer())
        assert.deepEqual([sha1(served), item.data.hash], [sha1(data), sha1(data)], 'served as uploaded')
        assert.equal((await openBoard(db, chart.name))?.notesHash, chart.notesHash, 'the board stays open')
        assert.match(
            logged.at(-1)!,
            new RegExp(`^admin#admin edited ${chart.name} \\(plain-song-\\w+\\): data Drive → ${sha1(data).slice(0, 8)}$`),
        )
    })

    it('archives the board when the notes change, and takes plays on the new notes only', async () => {
        const level = changed((l) => {
            const note = l.entities.find((e) => isScoredArchetype(e.archetype) && e.data?.some((d) => d.value !== undefined))!
            note.data!.find((d) => d.value !== undefined)!.value! += 1
        })
        // Not gzipped: served gzipped.
        const data = Buffer.from(JSON.stringify(level))
        assert.deepEqual(await editData(chart.name, data), [200, 200])
        const { item } = await details(chart.name)
        assert.equal(urlKey(item.data.url), sha1(data))
        const served = Buffer.from(await (await request(item.data.url!)).arrayBuffer())
        assert.equal(notesHash(JSON.parse(gunzipSync(served).toString('utf8')) as Level), notesHash(level))
        assert.equal(await openBoard(db, chart.name), undefined, 'no board until the first play')
        assert.deepEqual(
            (await boardsOf(db, chart.name)).map((b) => b.archived),
            [true],
        )
        assert.match(logged.at(-1)!, /data \w{8} → \w{8}; board archived$/)

        assert.equal(await submitPlay({ ...item, data: { hash: sha1(drive) } }), 400, "Drive's notes are no longer served")
        assert.equal(await submitPlay({ ...item, data: { hash: item.data.hash } }), 200)
    })

    it("serves Drive's data again when it is cleared, reopening its board", async () => {
        assert.deepEqual(await editData(chart.name, ''), [200])
        const { item } = await details(chart.name)
        assert.equal(urlKey(item.data.url), dataKey(song, chart))
        assert.equal((await openBoard(db, chart.name))?.notesHash, chart.notesHash)
        assert.match(logged.at(-1)!, /data \w{8} → Drive; earlier board reopened$/)
        assert.equal((await loadLevelOverrides(db, read)).size, 0)
    })

    it('serves an unbuildable level once it has data, no longer listed as unbuildable', async () => {
        const hidden = async () =>
            ((await (await request('/sonolus/levels/list?type=problems&kind=unbuildable', admin)).json()) as { items: Tagged[] }).items.map(
                (i) => i.name,
            )
        assert.equal((await request(`/sonolus/levels/${broken.name}`, player)).status, 404)
        assert.ok((await hidden()).includes(broken.name))

        assert.deepEqual(await editData(broken.name, drive), [200, 200])
        const { item } = await details(broken.name, player)
        assert.equal(urlKey(item.data.url), sha1(drive))
        assert.ok(!(await hidden()).includes(broken.name))
        assert.equal(await submitPlay({ ...item, data: { hash: item.data.hash } }), 200)
        // Read again at startup, with its notes.
        const loaded = (await loadLevelOverrides(db, read)).get(broken.name)
        assert.deepEqual([loaded?.dataKey, loaded?.notesHash], [sha1(drive), chart.notesHash])
    })

    it("refuses data the engine can't play, and changes nothing", async () => {
        const overridden = (await loadLevelOverrides(db, read)).size
        const strange = gzipSync(JSON.stringify(changed((l) => (l.entities[1]!.archetype = 'MysteryNote'))))
        assert.deepEqual(await editData(chart.name, strange), [200, 400])
        assert.match(logged.at(-1)!, /refused: data: the engine has no archetype MysteryNote$/)
        assert.deepEqual(await editData(chart.name, Buffer.from('not level data')), [200, 400])
        assert.deepEqual(await editData(chart.name, gzipSync(JSON.stringify({ bgmOffset: 0, entities: [] }))), [200, 400])
        assert.match(logged.at(-1)!, /refused: data: no notes to score$/)
        assert.equal((await loadLevelOverrides(db, read)).size, overridden)
        assert.equal(urlKey((await details(chart.name)).item.data.url), dataKey(song, chart))
    })
})
