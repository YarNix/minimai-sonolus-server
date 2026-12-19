import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import type { LevelItem, ServiceUserProfile } from '@sonolus/core'
import sharp from 'sharp'

import { ADMIN_UPLOAD_BYTES } from '../src/admin/edit.js'
import { createActivity } from '../src/admin/activity.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { simaiConverter } from '../src/converter/index.js'
import { listActivity } from '../src/db/activity.js'
import { openDatabase } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { loadOverrides } from '../src/db/overrides.js'
import { DbSessions } from '../src/db/sessions.js'
import { toBackground } from '../src/files/background.js'
import { createBuilders } from '../src/files/builders.js'
import { createFfmpeg, hasFfmpeg } from '../src/files/ffmpeg.js'
import { bgmKey, coverKey, derivedBackgroundKey, derivedPreviewKey, previewKey } from '../src/files/keys.js'
import { ResourceIndex } from '../src/files/route.js'
import { toThumbnail } from '../src/files/thumbnail.js'
import { createApp } from '../src/sonolus/server.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

const available = await hasFfmpeg()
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

/** A sine tone `seconds` long, in `ext`. */
const tone = async (seconds: number, ext: string, frequency = 440) => {
    const dir = await mkdtemp(join(tmpdir(), 'tone-'))
    const file = join(dir, `tone.${ext}`)
    await new Promise<void>((resolve, reject) =>
        execFile(
            'ffmpeg',
            ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=${seconds}`, '-y', file],
            (e) => (e ? reject(e) : resolve()),
        ),
    )
    const bytes = await readFile(file)
    await rm(dir, { recursive: true, force: true })
    return bytes
}
const image = () =>
    sharp({ create: { width: 600, height: 600, channels: 3, background: '#3366cc' } })
        .png()
        .toBuffer()

describe('admins replacing music, cover and preview', { skip: available ? false : 'ffmpeg is not on PATH' }, () => {
    let db: Awaited<ReturnType<typeof openDatabase>>
    let base: () => string
    let close: () => void
    let admin: string
    let player: string
    const sample = { song: undefined as unknown as Awaited<ReturnType<typeof ingestSample>>['catalog']['songs'][number] }
    let store: Awaited<ReturnType<typeof ingestSample>>['store']
    const logged: string[] = []

    before(async () => {
        const { catalog, store: s, sources } = await ingestSample()
        store = s
        sample.song = catalog.songs.find((song) => song.songKey.startsWith('plain-song'))!
        db = await migratedDatabase()
        await recordLevels(db, catalog)
        const sessions = new DbSessions(db)
        admin = (await sessions.create(profile('a'.repeat(64), 'admin'))).session
        player = (await sessions.create(profile('b'.repeat(64), 'player'))).session
        const audio = createFfmpeg()
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog,
            store,
            builders: createBuilders(sources, simaiConverter, { audio, thumbnail: toThumbnail }),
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
            songOverrides: await loadOverrides(db),
            uploadTools: { audio, thumbnail: toThumbnail, background: toBackground },
            activity: createActivity(db),
        })
        const server = app.listen(0)
        base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))

    const level = () => sample.song.charts[0]!.name
    const headers = (session?: string): Record<string, string> => (session ? { 'sonolus-session': session } : {})
    const details = async (session = admin) =>
        (await (await fetch(`${base()}/sonolus/levels/${level()}`, { headers: headers(session) })).json()) as {
            item: LevelItem
            actions: { type: string; options: { query: string; def: string }[] }[]
        }
    /** `null` submits signed out. */
    const submit = (values: string, session: string | null = admin) =>
        fetch(`${base()}/sonolus/levels/${level()}/submit`, {
            method: 'POST',
            headers: { ...headers(session ?? undefined), 'content-type': 'application/json' },
            body: JSON.stringify({ values: `type=edit${values}` }),
        })
    const upload = (key: string, files: Buffer[], session = admin) => {
        const form = new FormData()
        for (const f of files) form.append('files', new Blob([new Uint8Array(f)]), sha1(f))
        return fetch(`${base()}/sonolus/levels/${level()}/upload`, {
            method: 'POST',
            headers: { ...headers(session), 'sonolus-upload-key': key },
            body: form,
        })
    }
    /** Submits the form with these fields, uploads the files it asks for, and returns the two statuses. */
    const editWith = async (fields: Partial<Record<'bgm' | 'cover' | 'preview', Buffer | ''>>) => {
        const values = Object.entries(fields)
            .map(([f, v]) => `&${f}=${v === '' ? '' : sha1(v)}`)
            .join('')
        const response = await submit(values)
        if (response.status !== 200) return [response.status]
        const { key, hashes } = (await response.json()) as { key: string; hashes: string[] }
        if (hashes.length === 0) return [200]
        const files = Object.values(fields).filter((v): v is Buffer => v !== '')
        assert.deepEqual(hashes.sort(), files.map(sha1).sort(), 'asks for exactly the new files')
        return [200, (await upload(key, files)).status]
    }
    const urlKey = (url: string | null | undefined) => url?.split('/').pop()
    const form = async () =>
        Object.fromEntries((await details()).actions.find((a) => a.type === 'edit')!.options.map((o) => [o.query, o.def]))

    it('offers the Edit form to admins only, each field empty while Drive serves the file', async () => {
        assert.deepEqual(await form(), { data: '', bgm: '', cover: '', preview: '' })
        assert.deepEqual(Object.keys(await form()), ['cover', 'bgm', 'preview', 'data'], 'in this order')
        assert.deepEqual((await details(player)).actions, [])
    })
    it('changes nothing for an untouched form, and refuses anyone but an admin', async () => {
        assert.deepEqual(await editWith({}), [200])
        assert.equal((await loadOverrides(db)).size, 0)
        assert.equal((await submit('&bgm=' + 'a'.repeat(40), player)).status, 404)
        assert.equal((await submit('&bgm=' + 'a'.repeat(40), null)).status, 401)
        assert.equal((await submit('&bgm=nothex')).status, 400)
    })
    it('serves a new music file as MP3, with a preview cut from it, for every level of the song', async () => {
        const music = await tone(20, 'ogg')
        assert.deepEqual(await editWith({ bgm: music }), [200, 200])
        const [edited] = await listActivity(db, { kinds: ['song.edit'], limit: 1 })
        assert.deepEqual([edited?.detail.songTitle, edited?.detail.changed], [sample.song.title, ['bgm', 'preview']])
        const { item } = await details()
        assert.equal(urlKey(item.bgm.url), sha1(music))
        const served = Buffer.from(await (await fetch(`${base()}${item.bgm.url}`)).arrayBuffer())
        assert.equal(item.bgm.hash, sha1(served))
        assert.ok(served.subarray(0, 3).toString('latin1') === 'ID3' || served[0] === 0xff, 'MP3')
        assert.equal(urlKey(item.preview?.url), derivedPreviewKey(sha1(music), sample.song.demoSeek!, sample.song.demoLen))
        assert.ok(await store.head(`uploads/${sha1(music)}`), 'the original is kept')
        const other = (await (await fetch(`${base()}/sonolus/levels/${sample.song.charts[1]!.name}`)).json()) as { item: LevelItem }
        assert.equal(urlKey(other.item.bgm.url), sha1(music), 'every difficulty')
        assert.deepEqual(await form(), {
            data: '',
            bgm: sha1(music),
            cover: '',
            preview: derivedPreviewKey(sha1(music), sample.song.demoSeek!, sample.song.demoLen),
        })
        assert.match(logged.at(-1)!, /^admin#admin edited plain-song-\w+: bgm Drive → \w{8}, preview Drive → \w{8}$/)
    })
    it('keeps an uploaded preview through a music upload and a music revert', async () => {
        const clip = await tone(8, 'wav', 660)
        assert.deepEqual(await editWith({ preview: clip }), [200, 200])
        assert.equal(urlKey((await details()).item.preview?.url), sha1(clip))
        assert.deepEqual(await editWith({ bgm: await tone(20, 'mp3', 550) }), [200, 200])
        assert.equal(urlKey((await details()).item.preview?.url), sha1(clip), 'not replaced by a cut')
        assert.deepEqual(await editWith({ bgm: '' }), [200])
        const { item } = await details()
        assert.equal(urlKey(item.bgm.url), bgmKey(sample.song), "Drive's music again")
        assert.equal(urlKey(item.preview?.url), sha1(clip), 'the uploaded preview stays')
    })
    it("serves Drive's preview again when it is cleared, and takes a cut preview with a music revert", async () => {
        assert.deepEqual(await editWith({ preview: '' }), [200])
        assert.equal(urlKey((await details()).item.preview?.url), previewKey(sample.song))
        const music = await tone(20, 'wav', 330)
        assert.deepEqual(await editWith({ bgm: music }), [200, 200])
        assert.equal(
            urlKey((await details()).item.preview?.url),
            derivedPreviewKey(sha1(music), sample.song.demoSeek!, sample.song.demoLen),
        )
        assert.deepEqual(await editWith({ bgm: '' }), [200])
        assert.equal(urlKey((await details()).item.preview?.url), previewKey(sample.song), 'the cut preview went with it')
        assert.equal((await loadOverrides(db)).size, 0)
    })
    it('serves a new cover through the thumbnail recipe, with a background made from it', async () => {
        const cover = await image()
        assert.deepEqual(await editWith({ cover }), [200, 200])
        const { item } = await details()
        assert.equal(urlKey(item.cover.url), sha1(cover))
        const served = Buffer.from(await (await fetch(`${base()}${item.cover.url}`)).arrayBuffer())
        assert.deepEqual([(await sharp(served).metadata()).format, item.cover.hash], ['jpeg', sha1(served)])
        // The level's background is made from the uploaded cover, its thumbnail the cover.
        const background = item.useBackground.useDefault ? undefined : item.useBackground.item
        assert.equal(urlKey(background?.image.url), derivedBackgroundKey(sha1(cover)))
        assert.equal(urlKey(background?.thumbnail.url), sha1(cover))
        const png = Buffer.from(await (await fetch(`${base()}${background!.image.url}`)).arrayBuffer())
        assert.deepEqual([(await sharp(png).metadata()).format, background!.image.hash], ['png', sha1(png)])
        assert.match(logged.at(-1)!, /cover Drive → \w{8}, background Drive → \w{8}$/)

        assert.deepEqual(await editWith({ cover: '' }), [200])
        const reverted = (await details()).item
        assert.equal(urlKey(reverted.cover.url), coverKey(sample.song))
        const drives = reverted.useBackground.useDefault ? undefined : reverted.useBackground.item
        assert.notEqual(urlKey(drives?.image.url), derivedBackgroundKey(sha1(cover)), "Drive's background again")
        assert.equal((await loadOverrides(db)).size, 0)
    })
    it('refuses a file that is not the one submitted, or not readable, and changes nothing', async () => {
        const music = await tone(20, 'ogg', 770)
        const response = await submit(`&bgm=${sha1(music)}`)
        const { key } = (await response.json()) as { key: string }
        assert.equal((await upload(key, [await tone(20, 'ogg', 880)])).status, 400, 'another file')
        const junk = Buffer.from('not audio at all')
        assert.deepEqual(await editWith({ bgm: junk }), [200, 400])
        assert.equal((await loadOverrides(db)).size, 0)
        assert.match(logged.at(-1)!, /refused: bgm: /)
    })
    it(`takes a music file up to ${ADMIN_UPLOAD_BYTES / 1024 / 1024} MB`, async () => {
        const big = await tone(190, 'wav', 220)
        assert.ok(big.length > 15 * 1024 * 1024, `${big.length} bytes`)
        assert.deepEqual(await editWith({ bgm: big }), [200, 200])
        assert.deepEqual(await editWith({ bgm: '' }), [200])
    })
})
