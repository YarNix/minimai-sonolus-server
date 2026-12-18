import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, it } from 'node:test'

import express from 'express'

import { BACKGROUND_CONFIGURATION, BACKGROUND_CONSTANTS, BACKGROUND_DATA } from '../src/files/background.js'
import type { Builders } from '../src/files/builders.js'
import { buildKeyIndex, type BuildRequest, objectName } from '../src/files/keys.js'
import { createPublisher } from '../src/files/publish.js'
import { REDIRECT_CACHE_CONTROL, ResourceIndex, createFileHandler, createFiles } from '../src/files/route.js'
import { FlakyStore, MemoryStore } from '../src/storage/memoryStore.js'
import { ingestSample, listenDuringSuite } from './support.js'

const { catalog } = await ingestSample()
const index = buildKeyIndex(catalog)
const request = (kind: BuildRequest['kind']) => [...index.values()].find((r) => r.kind === kind)!
const cover = request('level_cover')
const data = request('level_data')
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')

describe('file route', () => {
    const store = new MemoryStore()
    const resources = new ResourceIndex()
    const calls: Record<string, number> = { cover: 0, data: 0 }
    let failData = false
    let clock = 0
    const builders: Builders = {
        cover: async () => (calls.cover!++, { body: Buffer.from('cover-bytes'), contentType: 'image/jpeg' }),
        data: async () => {
            calls.data!++
            await new Promise((r) => setTimeout(r, 30))
            if (failData) throw new Error('conversion failed')
            return { body: Buffer.from('level-bytes'), contentType: 'application/octet-stream' }
        },
        bgm: async () => ({ body: Buffer.from('x'), contentType: 'audio/mpeg' }),
        preview: async () => ({ body: Buffer.from('x'), contentType: 'audio/mpeg' }),
        background: async () => ({ body: Buffer.from('background-bytes'), contentType: 'image/png' }),
    }
    const app = express()
    app.get(
        '/files/:type/:item/:key',
        createFileHandler({
            store,
            index,
            builders,
            resources,
            failurePauseMs: 600_000,
            now: () => clock,
            constants: BACKGROUND_CONSTANTS,
        }),
    )
    const base = listenDuringSuite(app)
    const get = (kind: string, key: string) => fetch(`${base()}/files/${objectName(kind, key)}`)

    it("serves the backgrounds' constant files from memory, and only under their own key", async () => {
        for (const [kind, file] of [
            ['background_data', BACKGROUND_DATA],
            ['background_configuration', BACKGROUND_CONFIGURATION],
        ] as const) {
            const response = await get(kind, file.key)
            assert.equal(response.status, 200)
            assert.equal(response.headers.get('cache-control'), 'public, max-age=31536000, immutable')
            assert.deepEqual(Buffer.from(await response.arrayBuffer()), file.body)
            assert.equal((await get(kind, 'a'.repeat(40))).status, 404)
        }
        assert.equal(await store.head(objectName('background_data', BACKGROUND_DATA.key)), null, 'never stored')
    })
    it("builds a song's background image as PNG", async () => {
        const background = [...index.values()].find((r) => r.kind === 'background_image')!
        const response = await get('background_image', background.key)
        assert.deepEqual(
            [response.status, response.headers.get('content-type'), await response.text()],
            [200, 'image/png', 'background-bytes'],
        )
    })
    it('answers 404 for an unknown kind, a malformed key and an unknown key', async () => {
        assert.equal((await get('video', cover.key)).status, 404)
        assert.equal((await get('level_cover', 'nothex')).status, 404)
        assert.equal((await get('level_cover', 'a'.repeat(40))).status, 404)
    })

    it('builds on the first request with the contract headers, then serves from storage', async () => {
        const first = await get('level_cover', cover.key)
        assert.equal(first.status, 200)
        assert.equal(first.headers.get('content-type'), 'image/jpeg')
        assert.equal(first.headers.get('cache-control'), 'public, max-age=31536000, immutable')
        assert.equal(first.headers.get('content-length'), '11')
        assert.equal(await first.text(), 'cover-bytes')
        assert.equal(first.headers.get('content-encoding'), null)
        const second = await get('level_cover', cover.key)
        assert.equal(await second.text(), 'cover-bytes')
        assert.equal(calls.cover, 1)
    })

    it('remembers the SHA-1 of a built cover', () => assert.equal(resources.sha1('level_cover', cover.key), sha1('cover-bytes')))

    it('builds once for ten simultaneous requests, and remembers the SHA-1 of any kind', async () => {
        const responses = await Promise.all(Array.from({ length: 10 }, () => get('level_data', data.key)))
        assert.deepEqual(new Set(responses.map((r) => r.status)), new Set([200]))
        assert.equal(calls.data, 1)
        assert.equal(resources.sha1('level_data', data.key), sha1('level-bytes'))
    })

    it('hashes a stored file it has no hash for as it serves it', async () => {
        const bgm = request('level_bgm')
        await store.put(objectName('level_bgm', bgm.key), Buffer.from('stored-before'))
        assert.equal(resources.sha1('level_bgm', bgm.key), undefined)
        assert.equal(await (await get('level_bgm', bgm.key)).text(), 'stored-before')
        for (let i = 0; i < 100 && !resources.sha1('level_bgm', bgm.key); i++) await new Promise((r) => setTimeout(r, 5))
        assert.equal(resources.sha1('level_bgm', bgm.key), sha1('stored-before'))
    })

    it('serves an object that is no longer in the catalog index', async () => {
        const old = 'b'.repeat(40)
        await store.put(objectName('level_data', old), Buffer.from('archived'))
        assert.equal(await (await get('level_data', old)).text(), 'archived')
    })

    it('answers 502 after a failed build and does not retry until the pause has passed', async () => {
        const other = [...index.values()].filter((r) => r.kind === 'level_data')[1]!
        failData = true
        assert.equal((await get('level_data', other.key)).status, 502)
        assert.equal((await get('level_data', other.key)).status, 502)
        assert.equal(calls.data, 2)
        failData = false
        clock = 600_001
        assert.equal((await get('level_data', other.key)).status, 200)
        assert.equal(calls.data, 3)
    })
})

describe('warming a file', () => {
    const until = async (check: () => boolean) => {
        for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
        assert.ok(check())
    }
    const coverBuilder =
        (count: { n: number }): Builders['cover'] =>
        async () => (count.n++, { body: Buffer.from('cover-bytes'), contentType: 'image/jpeg' })
    const unused = async () => {
        throw new Error('not built here')
    }

    it('builds in the background once, and records the hash', async () => {
        const store = new MemoryStore()
        const resources = new ResourceIndex()
        const count = { n: 0 }
        const files = createFiles({
            store,
            index,
            resources,
            builders: { cover: coverBuilder(count), data: unused, bgm: unused, preview: unused, background: unused },
        })
        files.warm('level_cover', cover.key)
        files.warm('level_cover', cover.key)
        await until(() => resources.sha1('level_cover', cover.key) !== undefined)
        assert.equal(count.n, 1)
        assert.ok(await store.get(objectName('level_cover', cover.key)))
    })
    it('reads the hash of a stored file without building it', async () => {
        const store = new MemoryStore()
        await store.put(objectName('level_cover', cover.key), Buffer.from('stored-bytes'))
        const resources = new ResourceIndex()
        const count = { n: 0 }
        const files = createFiles({
            store,
            index,
            resources,
            builders: { cover: coverBuilder(count), data: unused, bgm: unused, preview: unused, background: unused },
        })
        files.warm('level_cover', cover.key)
        await until(() => resources.sha1('level_cover', cover.key) !== undefined)
        assert.equal(count.n, 0)
    })
    it('swallows a failed build and reports it', async () => {
        const errors: unknown[] = []
        const files = createFiles({
            store: new MemoryStore(),
            index,
            builders: { cover: unused, data: unused, bgm: unused, preview: unused, background: unused },
            onError: (error) => errors.push(error),
        })
        files.warm('level_cover', cover.key)
        await until(() => errors.length === 1)
    })
})

describe('files in the bucket', () => {
    // Closed after each test, passed or failed: a server left open would keep the run from ending.
    const servers: import('node:http').Server[] = []
    afterEach(() => {
        for (const server of servers.splice(0)) {
            server.close()
            server.closeAllConnections()
        }
    })
    const until = async (check: () => boolean) => {
        for (let i = 0; i < 100 && !check(); i++) await new Promise((r) => setTimeout(r, 5))
        assert.ok(check())
    }
    const setUp = () => {
        const store = new MemoryStore()
        const bucket = new FlakyStore(new MemoryStore())
        const resources = new ResourceIndex()
        const recorded: string[] = []
        let clock = 0
        const copier = createPublisher({
            store,
            bucket: { store: bucket, publicUrl: 'https://files.example' },
            record: async (kind, key, object) => (recorded.push(object), resources.setBucketObject(kind, key, object), true),
            failurePauseMs: 1000,
            now: () => clock,
        })
        // Every copy the route starts, so a test can wait for them to finish before saying what didn't happen. The
        // route starts one as it sends a file, before the response ends.
        const copies: Promise<boolean>[] = []
        const publisher = { ...copier, publish: (kind: string, key: string) => (copies.push(copier.publish(kind, key)), copies.at(-1)!) }
        const copied = () => Promise.all(copies)
        const app = express()
        const builders: Builders = {
            cover: async () => ({ body: Buffer.from('cover-bytes'), contentType: 'image/jpeg' }),
            data: async () => ({ body: Buffer.from('level-bytes'), contentType: 'application/octet-stream' }),
            bgm: async () => ({ body: Buffer.from('x'), contentType: 'audio/mpeg' }),
            preview: async () => ({ body: Buffer.from('x'), contentType: 'audio/mpeg' }),
            background: async () => ({ body: Buffer.from('x'), contentType: 'image/png' }),
        }
        app.get('/files/:type/:item/:key', createFileHandler({ store, index, builders, resources, publisher }))
        const server = app.listen(0)
        servers.push(server)
        const get = (kind: string, key: string) =>
            fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/files/${objectName(kind, key)}`, { redirect: 'manual' })
        return { store, bucket, resources, recorded, get, server, copied, tick: (ms: number) => (clock += ms) }
    }

    it('serves a file from the local store until it is copied, then redirects to the copy', async () => {
        const { bucket, recorded, get, server } = setUp()
        const first = await get('level_cover', cover.key)
        assert.deepEqual([first.status, await first.text()], [200, 'cover-bytes'], 'built and served here')
        await until(() => recorded.length === 1)
        assert.ok(await bucket.head(objectName('level_cover', cover.key)))
        const second = await get('level_cover', cover.key)
        assert.equal(second.status, 302)
        assert.equal(second.headers.get('location'), `https://files.example/${objectName('level_cover', cover.key)}`)
        assert.equal(second.headers.get('cache-control'), REDIRECT_CACHE_CONTROL)
        assert.equal(recorded.length, 1, 'copied once')
        server.close()
    })
    it('redirects a file recorded as copied, as loaded at startup', async () => {
        const { resources, get, server } = setUp()
        resources.load([
            { kind: 'level_data', key: data.key, size: 1, sha1: 'a'.repeat(40), bucketObject: objectName('level_data', data.key) },
        ])
        assert.equal((await get('level_data', data.key)).status, 302)
        server.close()
    })
    it('copies a stored file only once its hash is recorded', async () => {
        const { store, recorded, get, server, copied } = setUp()
        await store.put(objectName('level_cover', cover.key), Buffer.from('stored-bytes'))
        await (await get('level_cover', cover.key)).text()
        await copied()
        assert.equal(recorded.length, 0, 'hashed as it was served, no row yet')
        await (await get('level_cover', cover.key)).text()
        await until(() => recorded.length === 1)
        server.close()
    })
    it('keeps serving a file here while copying it fails, and copies it after the pause', async () => {
        const { bucket, recorded, get, server, tick, copied } = setUp()
        bucket.failPut = true
        await (await get('level_cover', cover.key)).text()
        await copied()
        bucket.failPut = false
        const again = await get('level_cover', cover.key)
        assert.deepEqual([again.status, await again.text()], [200, 'cover-bytes'])
        await copied()
        assert.equal(recorded.length, 0, 'still paused')
        tick(1000)
        await (await get('level_cover', cover.key)).text()
        await until(() => recorded.length === 1)
        server.close()
    })
})
