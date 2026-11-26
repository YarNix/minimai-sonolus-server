import { createHash } from 'node:crypto'

import type { FileRef } from '../catalog/schema.js'
import type { DriveSource } from '../drive/source.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { SingleFlight } from './singleFlight.js'

export const readAll = async (stream: AsyncIterable<unknown>) => {
    const chunks: Buffer[] = []
    for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array))
    return Buffer.concat(chunks)
}

/** The object a Drive file is kept under: by its id and modified time, so a new version is a new object. */
export const sourceObject = (ref: Pick<FileRef, 'id' | 'modified'>) => {
    const id = ref.id.replace(/[^A-Za-z0-9_-]/g, '_')
    return `source/${id}-${createHash('sha1').update(ref.modified).digest('hex').slice(0, 10)}`
}

/**
 * Source files fetched from Drive, kept by file id and modified time so a rebuild never downloads twice. It is a
 * cache: a file deleted from it is downloaded again when next needed.
 */
export class SourceCache {
    downloads = 0
    private refreshed = new Set<string>()
    /** Requests for one file at once share its read or download. */
    private flight = new SingleFlight()

    constructor(
        private store: ObjectStore,
        private drive: DriveSource,
        private refresh = false,
    ) {}

    objectName(ref: Pick<FileRef, 'id' | 'modified'>) {
        return sourceObject(ref)
    }

    /** The cached bytes, without downloading. */
    async cached(ref: Pick<FileRef, 'id' | 'modified'>): Promise<Buffer | undefined> {
        const hit = await this.store.get(this.objectName(ref))
        return hit ? readAll(hit.stream) : undefined
    }

    get(ref: FileRef): Promise<Buffer> {
        const name = this.objectName(ref)
        return this.flight.run(name, () => this.fetch(name, ref))
    }

    private async fetch(name: string, ref: FileRef): Promise<Buffer> {
        if (!this.refresh || this.refreshed.has(name)) {
            const hit = await this.store.get(name)
            if (hit) return readAll(hit.stream)
        }
        const bytes = await this.drive.download(ref.id)
        this.downloads++
        this.refreshed.add(name)
        await this.store.put(name, bytes)
        return bytes
    }
}
