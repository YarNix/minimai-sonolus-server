import { LIST_BATCH } from './api.js'
import type { DriveBatch, DriveFile, DriveSource } from './source.js'

/** Lists many folders in batches of `LIST_BATCH` (about 50 requests for every song folder). */
export const listAll = async (drive: DriveBatch, folderIds: string[]) => {
    const unique = [...new Set(folderIds)]
    const batches: string[][] = []
    for (let i = 0; i < unique.length; i += LIST_BATCH) batches.push(unique.slice(i, i + LIST_BATCH))
    const listings = new Map<string, DriveFile[]>()
    for (const result of await Promise.all(batches.map((ids) => drive.listFolders(ids)))) {
        for (const [id, files] of result) listings.set(id, files)
    }
    return { listings, requests: batches.length }
}

/** Answers `listFolder` from listings made up front; anything else goes to the inner source. */
export class ListedDrive implements DriveSource {
    constructor(
        private inner: DriveSource,
        private listings: ReadonlyMap<string, DriveFile[]>,
    ) {}

    async listFolder(folderId: string) {
        return this.listings.get(folderId) ?? this.inner.listFolder(folderId)
    }

    download(fileId: string) {
        return this.inner.download(fileId)
    }
}
