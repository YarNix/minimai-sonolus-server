import { createReadStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import type { ObjectStore } from './objectStore.js'

/** Objects are files under a folder, so a dev can open them. Keys may contain slashes. */
export class DiskStore implements ObjectStore {
    private root: string
    constructor(root: string) {
        this.root = resolve(root)
    }
    private path(key: string) {
        const p = resolve(this.root, key)
        if (!p.startsWith(this.root + sep)) throw new Error(`key escapes the store: ${key}`)
        return p
    }
    async put(key: string, body: Buffer) {
        const p = this.path(key)
        await mkdir(dirname(p), { recursive: true })
        // Write then rename, so a reader never sees half an object (R2 and S3 behave the same way).
        const tmp = `${p}.${process.pid}.${Date.now()}.tmp`
        await writeFile(tmp, body)
        await rename(tmp, p)
    }
    async get(key: string) {
        const p = this.path(key)
        const s = await stat(p).catch(() => null)
        if (!s?.isFile()) return null
        return { stream: createReadStream(p), size: s.size }
    }
    async head(key: string) {
        const s = await stat(this.path(key)).catch(() => null)
        return s?.isFile() ? { size: s.size } : null
    }
    async delete(key: string) {
        await rm(this.path(key), { force: true })
    }
    async list(prefix: string) {
        const out: string[] = []
        const walk = async (dir: string) => {
            for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
                const full = join(dir, e.name)
                if (e.isDirectory()) await walk(full)
                else if (!e.name.endsWith('.tmp')) out.push(full.slice(this.root.length + 1).split(sep).join('/'))
            }
        }
        await walk(this.root)
        return out.filter((k) => k.startsWith(prefix)).sort()
    }
}
