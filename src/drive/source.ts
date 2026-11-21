import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export type DriveFile = {
    id: string
    name: string
    modified: string
}

export interface DriveSource {
    /** The files of a folder, not its subfolders. */
    listFolder(folderId: string): Promise<DriveFile[]>
    download(fileId: string): Promise<Buffer>
}

/** Many folders' files in one request (the Drive API); callers keep each batch to `LIST_BATCH` folders. */
export interface DriveBatch {
    listFolders(folderIds: string[]): Promise<Map<string, DriveFile[]>>
}

export const hasBatch = (drive: object): drive is DriveBatch => typeof (drive as Partial<DriveBatch>).listFolders === 'function'

/** Walking folders: the song database builder lists the version folders and the song folders in them. */
export interface DriveTree {
    listSubfolders(folderId: string): Promise<DriveFile[]>
}

export class DriveError extends Error {
    constructor(
        message: string,
        readonly retryable: boolean,
        /** Google answered with its automated-traffic page ("Sorry..."): waiting seconds will not help. */
        readonly blocked = false,
    ) {
        super(message)
    }
}

/** A folder of folders on disk: `<root>/<folderId>/<file name>`. A file's id is `<folderId>/<file name>`. */
export class FixtureDriveSource implements DriveSource, DriveTree {
    constructor(private root: string) {}

    async listFolder(folderId: string) {
        return this.entries(folderId, false)
    }

    async listSubfolders(folderId: string) {
        return this.entries(folderId, true)
    }

    private async entries(folderId: string, folders: boolean) {
        const dir = join(this.root, folderId)
        const names = await readdir(dir).catch(() => {
            throw new DriveError(`no such folder: ${folderId}`, false)
        })
        const entries = await Promise.all(names.map(async (name) => ({ name, stats: await stat(join(dir, name)) })))
        return entries
            .filter((e) => e.stats.isDirectory() === folders)
            .map((e) => ({ id: folderId ? `${folderId}/${e.name}` : e.name, name: e.name, modified: e.stats.mtime.toISOString() }))
    }

    async download(fileId: string) {
        return readFile(join(this.root, fileId)).catch(() => {
            throw new DriveError(`no such file: ${fileId}`, false)
        })
    }
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const decode = (text: string) =>
    text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) =>
        name[0] === '#'
            ? String.fromCodePoint(name[1] === 'x' || name[1] === 'X' ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1)))
            : (ENTITIES[name.toLowerCase()] ?? whole),
    )

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad = (n: number) => String(n).padStart(2, '0')

/** Today's date where Drive renders the listing (US Pacific), as YYYY-MM-DD. */
export const pacificDate = (now: Date) => now.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })

/**
 * Drive's folder view shows `8/8/23` for earlier years, `Nov 3` for this year and `10:23 AM` for today.
 * Each becomes a date that stays the same as the display changes over time, except a time, which keeps
 * its minutes so that two uploads on one day differ; the next day it turns into a date, costing one
 * extra download.
 */
export const normalizeModified = (text: string, now: Date) => {
    const t = text.trim()
    let m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(t)
    if (m) return `20${m[3]}-${pad(Number(m[1]))}-${pad(Number(m[2]))}`
    const today = pacificDate(now)
    m = /^([A-Z][a-z]{2}) (\d{1,2})$/.exec(t)
    if (m && MONTHS.includes(m[1]!)) return `${today.slice(0, 4)}-${pad(MONTHS.indexOf(m[1]!) + 1)}-${pad(Number(m[2]))}`
    m = /^(\d{1,2}):(\d{2})\s*([AP]M)$/i.exec(t)
    if (m) return `${today}T${pad((Number(m[1]) % 12) + (m[3]!.toUpperCase() === 'PM' ? 12 : 0))}:${m[2]}`
    return t
}

/** Reads the files, or with `kind` 'folder' the subfolders, of a `drive.google.com/embeddedfolderview` page. */
export const parseFolderView = (html: string, now: Date, kind: 'file' | 'folder' = 'file'): DriveFile[] => {
    const files: DriveFile[] = []
    const entry = /<div class="flip-entry" id="entry-([\w-]+)"[\s\S]*?<a href="([^"]*)"[\s\S]*?<div class="flip-entry-title">([^<]*)<\/div>[\s\S]*?<div class="flip-entry-last-modified"><div>([^<]*)<\/div>/g
    for (const m of html.matchAll(entry)) {
        if (!m[2]!.includes(kind === 'file' ? '/file/d/' : '/drive/folders/')) continue
        files.push({ id: m[1]!, name: decode(m[3]!), modified: normalizeModified(decode(m[4]!), now) })
    }
    return files
}

const failure = (what: string, status: number) =>
    new DriveError(`${what}: HTTP ${status}`, status === 429 || status >= 500)

/** Public Drive folders without an API key: the embedded folder view to list, drive.usercontent to download. */
export class HttpDriveSource implements DriveSource, DriveTree {
    constructor(
        private fetch: Fetch = globalThis.fetch,
        private now: () => Date = () => new Date(),
    ) {}

    async listFolder(folderId: string) {
        return parseFolderView(await this.folderView(folderId), this.now())
    }

    async listSubfolders(folderId: string) {
        return parseFolderView(await this.folderView(folderId), this.now(), 'folder')
    }

    private async folderView(folderId: string) {
        const response = await this.get(`https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}&hl=en`, `folder ${folderId}`)
        const html = await response.text()
        if (!html.includes('flip-entries')) throw new DriveError(`folder ${folderId}: not a folder view (private or removed?)`, false)
        return html
    }

    async download(fileId: string) {
        const response = await this.get(
            `https://drive.usercontent.google.com/download?id=${encodeURIComponent(fileId)}&export=download&confirm=t`,
            `file ${fileId}`,
        )
        return Buffer.from(await response.arrayBuffer())
    }

    private async get(url: string, what: string) {
        let response: Response
        try {
            response = await this.fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; sonolus-catalog-server)' } })
        } catch (error) {
            throw new DriveError(`${what}: ${error instanceof Error ? error.message : String(error)}`, true)
        }
        if (!response.ok) throw failure(what, response.status)
        return response
    }
}
