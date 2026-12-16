import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

import type { ObjectStore } from './objectStore.js'

/**
 * Windows refuses to replace a file for a moment while something else has it open (a reader streaming it, another
 * process writing it, a virus scanner): tried again a few times before giving up.
 */
const renameRetrying = async (from: string, to: string) => {
    for (let attempt = 0; ; attempt++) {
        try {
            return await rename(from, to)
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (attempt >= 5 || (code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY')) throw error
            await new Promise((r) => setTimeout(r, 20 * 2 ** attempt))
        }
    }
}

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
    /** The write in progress for each path, so writes of one key take turns. */
    private writing = new Map<string, Promise<void>>()

    async put(key: string, body: Buffer) {
        const p = this.path(key)
        // Writes of one key at once take turns: on Windows, two renames onto one file at the same moment fail.
        const mine = (this.writing.get(p) ?? Promise.resolve()).catch(() => undefined).then(() => this.write(p, body))
        this.writing.set(p, mine)
        try {
            await mine
        } finally {
            if (this.writing.get(p) === mine) this.writing.delete(p)
        }
    }

    /** Write then rename, so a reader never sees half an object (R2 and S3 behave the same way). */
    private async write(p: string, body: Buffer) {
        await mkdir(dirname(p), { recursive: true })
        const tmp = `${p}.${randomUUID()}.tmp`
        await writeFile(tmp, body)
        try {
            await renameRetrying(tmp, p)
        } catch (error) {
            await rm(tmp, { force: true })
            throw error
        }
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
                else if (!e.name.endsWith('.tmp'))
                    out.push(
                        full
                            .slice(this.root.length + 1)
                            .split(sep)
                            .join('/'),
                    )
            }
        }
        await walk(this.root)
        return out.filter((k) => k.startsWith(prefix)).sort()
    }
}
