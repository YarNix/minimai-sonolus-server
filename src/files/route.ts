import { createHash } from 'node:crypto'

import type { Request, Response } from 'express'

import type { ObjectStore } from '../storage/objectStore.js'
import type { Builders } from './builders.js'
import type { ConstantFile } from './background.js'
import { type BuildRequest, KINDS, type Kind, builderOf, objectName } from './keys.js'
import { SingleFlight } from './singleFlight.js'
import { readAll } from './sources.js'

export type ResourceEntry = { kind: Kind; key: string; size: number; sha1?: string }

const sha1Of = (body: Buffer) => createHash('sha1').update(body).digest('hex')

/**
 * Built files with their size and SHA-1, which items carry so the app caches them (it caches by hash, not by
 * URL). `onRecord` hears each new or changed entry (to persist it).
 */
export class ResourceIndex {
    private entries = new Map<string, { size: number; sha1?: string }>()

    constructor(private onRecord?: (entry: Required<ResourceEntry>) => void) {}

    /** Entries recorded earlier (from the database at startup). */
    load(entries: Iterable<ResourceEntry>) {
        for (const { kind, key, size, sha1 } of entries) this.entries.set(objectName(kind, key), { size, sha1 })
    }

    record(kind: Kind, key: string, body: Buffer) {
        this.recordHashed({ kind, key, size: body.length, sha1: sha1Of(body) })
    }

    /** A file hashed as it was read (served from storage). */
    recordHashed(entry: Required<ResourceEntry>) {
        const { kind, key } = entry
        const known = this.entries.get(objectName(kind, key))
        if (known && known.size === entry.size && known.sha1 === entry.sha1) return
        this.entries.set(objectName(kind, key), { size: entry.size, sha1: entry.sha1 })
        this.onRecord?.(entry)
    }

    sha1(kind: Kind, key: string) {
        return this.entries.get(objectName(kind, key))?.sha1
    }
}

export type FileRouteDeps = {
    store: ObjectStore
    index: Map<string, BuildRequest>
    builders: Builders
    resources?: ResourceIndex
    failurePauseMs?: number
    now?: () => number
    onError?: (error: unknown, request: BuildRequest) => void
    /** Files served from memory, by object name (`background/data/<key>`): never built or stored. */
    constants?: ReadonlyMap<string, ConstantFile>
}

const DEFAULT_TYPES: Record<Kind, string> = {
    level_data: 'application/octet-stream',
    level_bgm: 'audio/mpeg',
    level_preview: 'audio/mpeg',
    level_cover: 'image/jpeg',
    background_image: 'image/png',
}

const isKind = (value: string): value is Kind => (KINDS as readonly string[]).includes(value)

export type Files = {
    handler: (req: Request, res: Response) => Promise<void>
    /**
     * Builds a file in the background if it is neither stored nor recently failed, and records an
     * already stored file in the resource index (persisted when there is a database).
     */
    warm: (kind: Kind, key: string) => void
}

export const createFiles = (deps: FileRouteDeps): Files => {
    const flight = new SingleFlight()
    const failedAt = new Map<string, number>()
    const pause = deps.failurePauseMs ?? 10 * 60_000
    const now = deps.now ?? Date.now

    const paused = (name: string) => {
        const failed = failedAt.get(name)
        return failed !== undefined && now() - failed < pause
    }

    const build = (name: string, request: BuildRequest) =>
        flight
            .run(name, async () => {
                const result = await deps.builders[builderOf(request.kind)](request)
                await deps.store.put(name, result.body, { contentType: result.contentType })
                deps.resources?.record(request.kind, request.key, result.body)
                return result
            })
            .then(
                (built) => (failedAt.delete(name), built),
                (error: unknown) => {
                    failedAt.set(name, now())
                    deps.onError?.(error, request)
                    throw error
                },
            )

    const send = (res: Response, kind: Kind, body: Buffer, contentType?: string) => {
        res.status(200)
            .set('Content-Type', contentType ?? DEFAULT_TYPES[kind])
            .set('Content-Length', String(body.length))
            .set('Cache-Control', 'public, max-age=31536000, immutable')
            .end(body)
    }

    const handler = async (req: Request, res: Response) => {
        // `/files/<type>/<item>/<key>`: the kind is `<type>_<item>`.
        const kind = `${String(req.params.type)}_${String(req.params.item)}`
        const key = String(req.params.key)
        const constant = deps.constants?.get(objectName(kind, key))
        if (constant) {
            res.status(200)
                .set('Content-Type', constant.contentType)
                .set('Content-Length', String(constant.body.length))
                .set('Cache-Control', 'public, max-age=31536000, immutable')
                .end(constant.body)
            return
        }
        if (!isKind(kind) || !/^[0-9a-f]{40}$/.test(key)) return void res.status(404).end()
        const name = objectName(kind, key)

        const stored = await deps.store.get(name)
        if (stored) {
            res.status(200)
                .set('Content-Type', stored.contentType ?? DEFAULT_TYPES[kind])
                .set('Content-Length', String(stored.size))
                .set('Cache-Control', 'public, max-age=31536000, immutable')
            // A file stored before its hash was recorded (or before every kind had one): hashed as it is served.
            const resources = deps.resources
            if (resources && !resources.sha1(kind, key)) {
                const hash = createHash('sha1')
                let size = 0
                stored.stream.on('data', (chunk: Buffer) => (hash.update(chunk), (size += chunk.length)))
                stored.stream.on('end', () => resources.recordHashed({ kind, key, size, sha1: hash.digest('hex') }))
            }
            stored.stream.on('error', () => res.destroy()).pipe(res)
            return
        }

        const request = deps.index.get(name)
        if (!request) return void res.status(404).end()
        if (paused(name)) return void res.status(502).end()

        try {
            const built = await build(name, request)
            send(res, kind, built.body, built.contentType)
        } catch {
            res.status(502).end()
        }
    }

    const warming = new Set<string>()
    const warm = (kind: Kind, key: string) => {
        const name = objectName(kind, key)
        const request = deps.index.get(name)
        if (!request || warming.has(name) || paused(name)) return
        warming.add(name)
        void (async () => {
            const stored = await deps.store.get(name)
            if (stored) deps.resources?.record(kind, key, await readAll(stored.stream))
            else await build(name, request)
        })()
            .catch(() => undefined)
            .finally(() => warming.delete(name))
    }

    return { handler, warm }
}

export const createFileHandler = (deps: FileRouteDeps) => createFiles(deps).handler
