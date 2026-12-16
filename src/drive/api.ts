import { type DriveBatch, DriveError, type DriveFile, type DriveSource, type DriveTree, type Fetch, pacificDate } from './source.js'

const API = 'https://www.googleapis.com/drive/v3/files'
const FOLDER = 'application/vnd.google-apps.folder'
/** 403 reasons that clear up on their own; others (a bad key, a disabled API, the daily quota) do not. */
const RETRYABLE_403 = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'backendError'])

const BATCH_API = 'https://www.googleapis.com/batch/drive/v3'
/** Folders per `listFolders` request: one listing each in a batch request, which takes at most 100 calls. */
export const LIST_BATCH = 100

/**
 * `modifiedTime` in the form `HttpDriveSource` reads off the folder view: the Pacific date, with
 * hours and minutes when it is today there. The two sources then give the same source cache keys.
 */
export const listingModified = (modifiedTime: string, now: Date) => {
    const at = new Date(modifiedTime)
    const date = pacificDate(at)
    if (date !== pacificDate(now)) return date
    const time = at.toLocaleTimeString('en-GB', { timeZone: 'America/Los_Angeles', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    return `${date}T${time}`
}

type ApiFile = { id: string; name: string; mimeType: string; modifiedTime: string }
type ApiList = { files?: ApiFile[]; nextPageToken?: string }

const quote = (id: string) => `'${id.replace(/['\\]/g, '\\$&')}'`

/** Drive API v3 with an API key: public files only, no OAuth. */
export class ApiDriveSource implements DriveSource, DriveTree, DriveBatch {
    /** Set once Google blocks the API's downloads; later downloads go straight to `downloadFallback`. */
    downloadsBlocked = false

    constructor(
        private key: string,
        private fetch: Fetch = globalThis.fetch,
        private now: () => Date = () => new Date(),
        /**
         * Google blocks the API's download endpoint for an address after some hundred quick downloads
         * (an HTML "Sorry..." page, HTTP 403) while the public download link keeps working.
         */
        private downloadFallback?: DriveSource,
    ) {}

    async listFolder(folderId: string): Promise<DriveFile[]> {
        return this.entries(folderId, false)
    }

    async listSubfolders(folderId: string): Promise<DriveFile[]> {
        return this.entries(folderId, true)
    }

    /**
     * The files of up to `LIST_BATCH` folders in one batch request. (One query naming several parents
     * would be fewer calls, but Drive refuses it to an API key: 403 insufficientFilePermissions.) A folder
     * whose listing failed or runs past one page is left out, for the caller to list on its own.
     */
    async listFolders(folderIds: string[]): Promise<Map<string, DriveFile[]>> {
        if (folderIds.length > LIST_BATCH) throw new Error(`listFolders takes at most ${LIST_BATCH} folders`)
        const boundary = `batch_${Date.now().toString(36)}`
        const CRLF = '\r\n'
        const body =
            folderIds
                .map((id, i) => {
                    const params = this.listParams(`${quote(id)} in parents and trashed = false`)
                    return [
                        `--${boundary}`,
                        'Content-Type: application/http',
                        `Content-ID: <item${i}>`,
                        '',
                        `GET /drive/v3/files?${params.toString()}`,
                        '',
                        '',
                    ].join(CRLF)
                })
                .join('') + `--${boundary}--${CRLF}`
        const response = await this.get(BATCH_API, `${folderIds.length} folders`, {
            method: 'POST',
            headers: { 'content-type': `multipart/mixed; boundary=${boundary}` },
            body,
        })
        const replyBoundary = /boundary=("?)([^";]+)\1/.exec(response.headers.get('content-type') ?? '')?.[2]
        if (!replyBoundary) throw new DriveError(`${folderIds.length} folders: the batch reply is not multipart`, true)
        const byFolder = new Map<string, DriveFile[]>()
        for (const part of (await response.text()).split(`--${replyBoundary}`)) {
            const index = /Content-ID: <response-item(\d+)>/i.exec(part)?.[1]
            const status = /HTTP\/1\.1 (\d+)/.exec(part)
            const id = index === undefined ? undefined : folderIds[Number(index)]
            if (id === undefined || !status || status[1] !== '200') continue
            const bodyStart = part.indexOf('\r\n\r\n', status.index)
            const page = JSON.parse(part.slice(bodyStart).trim()) as ApiList
            if (page.nextPageToken) continue
            byFolder.set(
                id,
                (page.files ?? []).filter((f) => f.mimeType !== FOLDER).map((f) => this.file(f)),
            )
        }
        return byFolder
    }

    private async entries(folderId: string, folders: boolean): Promise<DriveFile[]> {
        const files: DriveFile[] = []
        await this.query(`${quote(folderId)} in parents and trashed = false`, `folder ${folderId}`, (f) => {
            if ((f.mimeType === FOLDER) === folders) files.push(this.file(f))
        })
        return files
    }

    private file(f: ApiFile): DriveFile {
        return { id: f.id, name: f.name, modified: listingModified(f.modifiedTime, this.now()) }
    }

    private async query(q: string, what: string, each: (file: ApiFile) => void) {
        let pageToken: string | undefined
        do {
            const params = this.listParams(q)
            if (pageToken) params.set('pageToken', pageToken)
            const page = (await (await this.get(`${API}?${params.toString()}`, what)).json()) as ApiList
            for (const f of page.files ?? []) each(f)
            pageToken = page.nextPageToken
        } while (pageToken)
    }

    private listParams(q: string) {
        return new URLSearchParams({
            q,
            fields: 'nextPageToken,files(id,name,mimeType,modifiedTime)',
            pageSize: '1000',
            supportsAllDrives: 'true',
            includeItemsFromAllDrives: 'true',
        })
    }

    async download(fileId: string): Promise<Buffer> {
        if (this.downloadsBlocked && this.downloadFallback) return this.downloadFallback.download(fileId)
        const params = new URLSearchParams({ alt: 'media', supportsAllDrives: 'true' })
        try {
            const response = await this.get(`${API}/${encodeURIComponent(fileId)}?${params.toString()}`, `file ${fileId}`)
            return Buffer.from(await response.arrayBuffer())
        } catch (error) {
            if (!(error instanceof DriveError && error.blocked && this.downloadFallback)) throw error
            this.downloadsBlocked = true
            return this.downloadFallback.download(fileId)
        }
    }

    /** The key goes in a header, not the URL, so it stays out of error messages and proxy logs. */
    private async get(url: string, what: string, init: RequestInit = {}) {
        let response: Response
        try {
            response = await this.fetch(url, {
                ...init,
                headers: { ...(init.headers as Record<string, string>), 'x-goog-api-key': this.key },
            })
        } catch (error) {
            throw new DriveError(`${what}: ${error instanceof Error ? error.message : String(error)}`, true)
        }
        if (response.ok) return response
        if (response.status === 403 && (response.headers.get('content-type') ?? '').includes('text/html')) {
            throw new DriveError(`${what}: HTTP 403 (Google's automated-traffic block)`, false, true)
        }
        type ApiError = { error?: { errors?: { reason?: string }[]; message?: string } }
        const reason = await response
            .json()
            .then((body) => (body as ApiError).error?.errors?.[0]?.reason ?? (body as ApiError).error?.message)
            .catch(() => undefined)
        const retryable = response.status === 429 || response.status >= 500 || (response.status === 403 && RETRYABLE_403.has(reason ?? ''))
        throw new DriveError(`${what}: HTTP ${response.status}${reason ? ` (${reason})` : ''}`, retryable)
    }
}
