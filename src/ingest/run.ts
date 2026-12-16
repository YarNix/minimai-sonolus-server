// One ingest run, shared by `npm run ingest` and the server's maintenance.
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { loadCatalog, validateCatalog } from '../catalog/load.js'
import type { Catalog } from '../catalog/schema.js'
import { indexZetaraku, type ZetarakuData } from '../catalog/zetaraku.js'
import type { Config } from '../config.js'
import type { Database } from '../db/database.js'
import { levelBody } from 'sonolus-minimai-engine'
import { type KnownSong, type BoardChanges, knownSongs, recordLevels, songsWithoutIdentity } from '../db/levels.js'
import { type ResourceRow, saveResources } from '../db/resources.js'
import { ListedDrive, listAll } from '../drive/prefetch.js'
import { type DriveSource, hasBatch } from '../drive/source.js'
import { objectName } from '../files/keys.js'
import { SourceCache } from '../files/sources.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { parseDevSongs, selectSongs } from './devSelect.js'
import { ingestSongs } from './ingest.js'
import type { SongRow } from './rows.js'
import { changedLines, describeDiff, diffVersions, versionsOfCatalog } from './versions.js'

export type IngestOptions = {
    /** Every song in songs.json; otherwise only those in dev-songs.txt. */
    all: boolean
    /** Download source files again even when cached. */
    refresh?: boolean
    /**
     * Write the database and catalog.json (the default). Without, the run only builds: files go to the store, and the
     * catalog and its level data rows are returned for a later apply (src/admin/catalogUpdate.ts).
     */
    apply?: boolean
    /** Only the song in this Drive folder (re-ingesting one song); the others are not built. */
    only?: string
    log?: (line: string) => void
}

export type IngestPaths = Pick<Config, 'songsJson' | 'zetarakuJson' | 'devSongs' | 'catalogPath'>

/**
 * Reads songs.json and the metadata, ingests, and writes the catalog (only when it validates). Every level's data is
 * stored as it is built (a key already stored is skipped). With a database, the level data's rows, the songs and
 * levels and the board changes are recorded first, so a failure there keeps the old catalog.
 */
export const runIngest = async (
    paths: IngestPaths,
    deps: { drive: DriveSource; store: ObjectStore; db?: Database },
    options: IngestOptions,
) => {
    const log = options.log ?? console.log
    const rows = JSON.parse(await readFile(paths.songsJson, 'utf8')) as SongRow[]
    const selected = options.only
        ? rows.filter((row) => row.id === options.only)
        : options.all
          ? rows
          : selectSongs(rows, parseDevSongs(await readFile(paths.devSongs, 'utf8')))
    if (options.only && selected.length === 0) throw new Error(`songs.json has no song in folder ${options.only}`)
    if (!options.all && !options.only) log(`development subset: ${selected.length} of ${rows.length} songs (pass --all for everything)`)

    const zetaraku = await readFile(paths.zetarakuJson, 'utf8').then(
        (text) => indexZetaraku(JSON.parse(text) as ZetarakuData),
        () => (log(`${paths.zetarakuJson} not found (npm run songs:build): no internal levels, versions or categories`), undefined),
    )
    const previous: Catalog | undefined = await loadCatalog(paths.catalogPath).catch(() => undefined)
    // With a database, songs keep the keys it knows; a failure there stops the run rather than renaming songs.
    let known: KnownSong[] | undefined
    if (deps.db) {
        const missing = await songsWithoutIdentity(deps.db)
        if (missing > 0) {
            throw new Error(
                `${missing} recorded song${missing === 1 ? ' has' : 's have'} no identity, so ingesting now could rename them (start the server once with a catalog that has them, which records it)`,
            )
        }
        known = await knownSongs(deps.db)
    }
    let drive = deps.drive
    if (hasBatch(drive)) {
        const { listings, requests } = await listAll(
            drive,
            selected.map((row) => row.id),
        )
        log(`listed ${listings.size} song folders in ${requests} Drive API requests`)
        drive = new ListedDrive(drive, listings)
    }
    const sources = new SourceCache(deps.store, drive, options.refresh ?? false)
    const dataPrefix = objectName('level_data', '')
    const stored = new Set((await deps.store.list(dataPrefix)).map((name) => name.slice(dataPrefix.length)))
    const levelData: ResourceRow[] = []
    let storedData = 0
    const onLevelData = async (key: string, level: Parameters<typeof levelBody>[0]) => {
        const body = levelBody(level)
        if (!stored.has(key)) {
            await deps.store.put(objectName('level_data', key), body, { contentType: 'application/octet-stream' })
            stored.add(key)
            storedData++
        }
        levelData.push({ kind: 'level_data', key, size: body.length, sha1: createHash('sha1').update(body).digest('hex') })
    }
    const { catalog, report, notesCheck } = await ingestSongs(selected, previous, { drive, sources, zetaraku, onLevelData, known })

    const errors = validateCatalog(catalog)
    if (errors.length > 0) throw new Error(`the new catalog is invalid, kept the old one: ${errors.slice(0, 5).join('; ')}`)
    if (options.apply === false || options.only) {
        log(`built ${catalog.songs.length} songs, ${sources.downloads} Drive downloads, ${storedData} level data files stored; not applied`)
        return {
            catalog,
            report,
            notesCheck,
            versions: diffVersions(versionsOfCatalog(previous), catalog),
            boardChanges: undefined,
            downloads: sources.downloads,
            storedData,
            levelData,
        }
    }
    let boardChanges: BoardChanges | undefined
    if (deps.db) {
        await saveResources(deps.db, levelData)
        boardChanges = await recordLevels(deps.db, catalog)
    }
    const versions = diffVersions(versionsOfCatalog(previous), catalog)
    await mkdir(dirname(paths.catalogPath), { recursive: true })
    await writeFile(paths.catalogPath, JSON.stringify(catalog, null, 2))
    log(
        `wrote ${paths.catalogPath}: ${catalog.songs.length} songs, ${sources.downloads} Drive downloads, ${storedData} level data files stored`,
    )
    const { exact, differs, noOfficial, unbuildable } = notesCheck
    log(
        `note counts against zetaraku: ${exact} exact, ${differs} differ (npm run charts:notes-diff), ${noOfficial} without official counts, ${unbuildable} unbuildable`,
    )
    log(describeDiff(versions))
    for (const line of changedLines(versions)) log(line)
    if (boardChanges) log(`boards: ${boardChanges.archived.length} archived, ${boardChanges.reopened.length} reopened`)
    return { catalog, report, notesCheck, versions, boardChanges, downloads: sources.downloads, storedData, levelData }
}
