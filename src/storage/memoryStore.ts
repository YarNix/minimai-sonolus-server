import { Readable } from 'node:stream'

import type { ObjectStore } from './objectStore.js'

export class MemoryStore implements ObjectStore {
    private objects = new Map<string, { body: Buffer; contentType?: string }>()

    async put(key: string, body: Buffer, opts?: { contentType?: string }) {
        this.objects.set(key, { body: Buffer.from(body), contentType: opts?.contentType })
    }
    async get(key: string) {
        const o = this.objects.get(key)
        if (!o) return null
        return { stream: Readable.from([o.body]), size: o.body.length, contentType: o.contentType }
    }
    async head(key: string) {
        const o = this.objects.get(key)
        return o ? { size: o.body.length } : null
    }
    async delete(key: string) {
        this.objects.delete(key)
    }
    async list(prefix: string) {
        return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort()
    }
}

/** Wraps a store and fails chosen calls, to test what happens when a put or get breaks. */
export class FlakyStore implements ObjectStore {
    failPut = false
    failGet = false
    constructor(private inner: ObjectStore) {}
    put(key: string, body: Buffer, opts?: { contentType?: string }) {
        if (this.failPut) return Promise.reject(new Error('injected put failure'))
        return this.inner.put(key, body, opts)
    }
    get(key: string) {
        if (this.failGet) return Promise.reject(new Error('injected get failure'))
        return this.inner.get(key)
    }
    head(key: string) { return this.inner.head(key) }
    delete(key: string) { return this.inner.delete(key) }
    list(prefix: string) { return this.inner.list(prefix) }
}
