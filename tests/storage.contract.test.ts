import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { DiskStore } from '../src/storage/diskStore.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import type { ObjectStore } from '../src/storage/objectStore.js'
import { S3Store } from '../src/storage/s3Store.js'
import { clearPrefix, s3Endpoint, underPrefix } from './rustfs.js'

const read = async (s: NonNullable<Awaited<ReturnType<ObjectStore['get']>>>) => {
    const chunks: Buffer[] = []
    for await (const c of s.stream) chunks.push(Buffer.from(c))
    return Buffer.concat(chunks)
}

// One suite, run against every implementation: if a fake passes, the real one must pass too.
const suite = (name: string, make: () => Promise<ObjectStore>, skip?: string) => {
    describe(name, { skip }, () => {
        let store: ObjectStore
        before(async () => {
            store = await make()
        })

        it('round-trips bytes', async () => {
            const body = Buffer.from([0, 1, 2, 250, 251, 255])
            await store.put('data/abc', body)
            const got = await store.get('data/abc')
            assert.ok(got)
            assert.equal(got.size, 6)
            assert.deepEqual(await read(got), body)
        })
        it('returns null for a missing key from get and head', async () => {
            assert.equal(await store.get('data/missing'), null)
            assert.equal(await store.head('data/missing'), null)
        })
        it('head reports the size', async () => {
            await store.put('bgm/x', Buffer.alloc(1234, 7))
            assert.deepEqual(await store.head('bgm/x'), { size: 1234 })
        })
        it('overwrites', async () => {
            await store.put('data/o', Buffer.from('one'))
            await store.put('data/o', Buffer.from('two!'))
            assert.deepEqual(await read((await store.get('data/o'))!), Buffer.from('two!'))
        })
        it('takes several writes of one key at once', async () => {
            // A song's cover and background build together and both store the same Drive source.
            const bodies = Array.from({ length: 8 }, () => Buffer.from('same bytes'))
            await Promise.all(bodies.map((body) => store.put('source/same', body)))
            assert.deepEqual(await read((await store.get('source/same'))!), Buffer.from('same bytes'))
        })
        it('deleting a missing key is not an error, deleting a present one removes it', async () => {
            await store.delete('data/never-existed')
            await store.put('data/d', Buffer.from('x'))
            await store.delete('data/d')
            assert.equal(await store.head('data/d'), null)
        })
        it('lists by prefix', async () => {
            await store.put('list/a', Buffer.from('1'))
            await store.put('list/b', Buffer.from('2'))
            await store.put('other/c', Buffer.from('3'))
            assert.deepEqual(await store.list('list/'), ['list/a', 'list/b'])
        })
        it('handles a 9 MB object', async () => {
            const big = Buffer.alloc(9 * 1024 * 1024, 3)
            await store.put('bgm/big', big)
            assert.equal((await store.head('bgm/big'))?.size, big.length)
            assert.equal((await read((await store.get('bgm/big'))!)).length, big.length)
        })
    })
}

suite('MemoryStore', async () => new MemoryStore())
// The wrapper the S3 suite uses against an external bucket.
suite('MemoryStore under a prefix', async () => underPrefix(new MemoryStore(), 'run-1/'))
it('clearPrefix deletes only what is under the prefix', async () => {
    const store = new MemoryStore()
    await underPrefix(store, 'run-1/').put('data/a', Buffer.from('1'))
    await store.put('kept', Buffer.from('2'))
    await clearPrefix(store, 'run-1/')
    assert.deepEqual(await store.list(''), ['kept'])
})

const dir = mkdtempSync(join(tmpdir(), 'diskstore-'))
suite('DiskStore', async () => new DiskStore(dir))
after(() => rmSync(dir, { recursive: true, force: true }))

// S3Store runs against a real RustFS container (see rustfs.ts), or the endpoint in the STORAGE_S3_* variables.
const s3 = await s3Endpoint()
let s3Store: S3Store | undefined
suite(
    'S3Store',
    async () => {
        if ('skip' in s3) throw new Error('unreachable')
        s3Store = new S3Store(s3.config)
        await s3Store.ensureBucket()
        return underPrefix(s3Store, s3.prefix)
    },
    'skip' in s3 ? s3.skip : undefined,
)
after(async () => {
    if ('skip' in s3) return
    try {
        if (s3Store) await clearPrefix(s3Store, s3.prefix)
    } finally {
        await s3.stop()
    }
})
