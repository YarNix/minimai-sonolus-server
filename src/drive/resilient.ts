import { type DriveBatch, DriveError, type DriveFile, type DriveSource, type DriveTree, hasBatch } from './source.js'

export type ResilientOptions = {
    concurrency?: number
    waits?: number[]
    sleep?: (ms: number) => Promise<void>
}

const looksLikeHtml = (bytes: Buffer) => /^\s*<(!doctype html|html)/i.test(bytes.subarray(0, 100).toString('utf8'))

export class ResilientDriveSource implements DriveSource, DriveTree {
    private active = 0
    private waiting: (() => void)[] = []
    private concurrency: number
    private waits: number[]
    private sleep: (ms: number) => Promise<void>
    /** Present when the inner source lists in batches (the Drive API); each batch is retried on its own. */
    listFolders?: DriveBatch['listFolders']

    constructor(
        private inner: DriveSource & Partial<DriveTree>,
        options: ResilientOptions = {},
    ) {
        this.concurrency = options.concurrency ?? 3
        this.waits = options.waits ?? [1000, 4000, 16000]
        this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
        if (hasBatch(inner)) this.listFolders = (ids) => this.run(() => inner.listFolders(ids))
    }

    listFolder(folderId: string): Promise<DriveFile[]> {
        return this.run(() => this.inner.listFolder(folderId))
    }

    listSubfolders(folderId: string): Promise<DriveFile[]> {
        const inner = this.inner
        if (!inner.listSubfolders) throw new Error('this Drive source cannot list subfolders')
        return this.run(() => inner.listSubfolders!(folderId))
    }

    download(fileId: string): Promise<Buffer> {
        return this.run(async () => {
            const bytes = await this.inner.download(fileId)
            if (looksLikeHtml(bytes)) throw new DriveError(`Drive sent an HTML page for ${fileId}`, true)
            return bytes
        })
    }

    private async run<T>(task: () => Promise<T>): Promise<T> {
        await this.acquire()
        try {
            for (let attempt = 0; ; attempt++) {
                try {
                    return await task()
                } catch (error) {
                    const wait = this.waits[attempt]
                    if (!(error instanceof DriveError) || !error.retryable || wait === undefined) throw error
                    await this.sleep(wait)
                }
            }
        } finally {
            this.release()
        }
    }

    private async acquire() {
        if (this.active < this.concurrency) {
            this.active++
            return
        }
        await new Promise<void>((resolve) => this.waiting.push(resolve))
    }

    private release() {
        const next = this.waiting.shift()
        if (next) next()
        else this.active--
    }
}
