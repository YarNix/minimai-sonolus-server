import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { loadConfig } from '../src/config.js'
import { BUCKET_CACHE_CONTROL, createPublisher } from '../src/files/publish.js'
import { readAll } from '../src/files/sources.js'
import { FlakyStore, MemoryStore } from '../src/storage/memoryStore.js'

const KEY = 'c'.repeat(40)
const COVER = `level/cover/${KEY}`

const setUp = (o: { record?: boolean; flaky?: boolean } = {}) => {
    const store = new MemoryStore()
    const inner = new MemoryStore()
    const bucket = o.flaky ? new FlakyStore(inner) : inner
    const recorded: string[] = []
    let clock = 0
    const errors: string[] = []
    const publisher = createPublisher({
        store,
        bucket: { store: bucket, publicUrl: 'https://files.example/' },
        record: async (_kind, _key, object) => (recorded.push(object), o.record ?? true),
        failurePauseMs: 1000,
        now: () => clock,
        onError: (_error, object) => errors.push(object),
    })
    return { store, bucket, inner, recorded, errors, publisher, tick: (ms: number) => (clock += ms) }
}

describe('copying files to the bucket', () => {
    it('copies the stored bytes, served as immutable, and records where they went', async () => {
        const { store, inner, recorded, publisher } = setUp()
        await store.put(COVER, Buffer.from('cover-bytes'), { contentType: 'image/jpeg' })
        assert.equal(await publisher.publish('level_cover', KEY), true)
        const copy = (await inner.get(COVER))!
        assert.equal((await readAll(copy.stream)).toString(), 'cover-bytes')
        assert.deepEqual([copy.contentType, copy.cacheControl], ['image/jpeg', BUCKET_CACHE_CONTROL])
        assert.deepEqual(recorded, [COVER])
        assert.equal(publisher.urlOf(COVER), `https://files.example/${COVER}`, 'one slash between the address and the object')
    })
    it('gives a file the type of its kind when the store kept none (as the disk store does)', async () => {
        const { store, inner, publisher } = setUp()
        await store.put(`level/bgm/${KEY}`, Buffer.from('mp3'))
        await store.put(`replay/data/${KEY}`, Buffer.from('replay'))
        await publisher.publish('level_bgm', KEY)
        await publisher.publish('replay_data', KEY)
        assert.equal((await inner.get(`level/bgm/${KEY}`))!.contentType, 'audio/mpeg')
        assert.equal((await inner.get(`replay/data/${KEY}`))!.contentType, 'application/octet-stream')
    })
    it('copies once for requests at the same time', async () => {
        const { store, recorded, publisher } = setUp()
        await store.put(COVER, Buffer.from('cover-bytes'))
        assert.deepEqual(await Promise.all([1, 2, 3].map(() => publisher.publish('level_cover', KEY))), [true, true, true])
        assert.equal(recorded.length, 1)
    })
    it('reports a file without a row as not recorded, so it is copied again later', async () => {
        const { store, recorded, publisher } = setUp({ record: false })
        await store.put(COVER, Buffer.from('cover-bytes'))
        assert.equal(await publisher.publish('level_cover', KEY), false)
        assert.equal(await publisher.publish('level_cover', KEY), false)
        assert.equal(recorded.length, 2)
    })
    it('after a failed copy, waits out the pause before trying again', async () => {
        const { store, bucket, errors, publisher, tick } = setUp({ flaky: true })
        await store.put(COVER, Buffer.from('cover-bytes'))
        ;(bucket as FlakyStore).failPut = true
        assert.equal(await publisher.publish('level_cover', KEY), false)
        ;(bucket as FlakyStore).failPut = false
        assert.equal(await publisher.publish('level_cover', KEY), false, 'paused')
        tick(1000)
        assert.equal(await publisher.publish('level_cover', KEY), true)
        assert.deepEqual(errors, [COVER])
    })
    it('fails without throwing when the file is not stored', async () => {
        const { errors, publisher } = setUp()
        assert.equal(await publisher.publish('level_cover', KEY), false)
        assert.deepEqual(errors, [COVER])
    })
})

describe('public bucket settings', () => {
    const all = {
        PUBLIC_BUCKET_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
        PUBLIC_BUCKET_ACCESS_KEY_ID: 'id',
        PUBLIC_BUCKET_SECRET_ACCESS_KEY: 'secret',
        PUBLIC_BUCKET_NAME: 'minimai-files',
        PUBLIC_BUCKET_URL: 'https://minimai-files.example/',
    }
    it('are off without any R2 setting', () => assert.equal(loadConfig({}).publicBucket, undefined))
    it('take all five, the region auto by default and the address without its trailing slash', () => {
        const bucket = loadConfig(all).publicBucket!
        assert.deepEqual([bucket.s3.bucket, bucket.s3.region, bucket.publicUrl], ['minimai-files', 'auto', 'https://minimai-files.example'])
    })
    it('refuse some without the others, naming what is missing', () => {
        const { PUBLIC_BUCKET_URL: _url, PUBLIC_BUCKET_SECRET_ACCESS_KEY: _secret, ...some } = all
        assert.throws(() => loadConfig(some), /PUBLIC_BUCKET_SECRET_ACCESS_KEY, PUBLIC_BUCKET_URL/)
    })
})
