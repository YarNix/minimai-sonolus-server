// Refreshes the song data ingest reads: zetaraku's list and the aliases, then songs.json built from the Drive.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { ZetarakuData } from '../catalog/zetaraku.js'
import type { Config } from '../config.js'
import type { DriveTree } from '../drive/source.js'
import { type SongDbReport, buildSongDb, createRomanizer, listSongFolders, parseAliases } from './build.js'

export const SOURCES = {
    zetaraku: 'https://dp4p6x0xfi5o9.cloudfront.net/maimai/data.json',
    aliases: 'https://github.com/lomotos10/GCM-bot/raw/refs/heads/main/data/aliases/en/maimai.tsv',
    adxConvertDb: 'https://raw.githubusercontent.com/trustytrojan/adx-convert-db/main/songs.json',
}

export const download = async (url: string, path: string, fetchFn: typeof fetch = fetch) => {
    const response = await fetchFn(url)
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, Buffer.from(await response.arrayBuffer()))
}

export type RefreshPaths = Pick<Config, 'songsJson' | 'zetarakuJson' | 'aliasesTsv' | 'driveRoot'>

/** Downloads the metadata, walks the songs from `drive.root` and writes songs.json. Returns the build report. */
export const refreshSongData = async (paths: RefreshPaths, drive: DriveTree, log: (line: string) => void = console.log): Promise<SongDbReport> => {
    if (paths.driveRoot === undefined) throw new Error('drive.root is required to build songs.json: the Drive folder of songs')
    await Promise.all([
        download(SOURCES.zetaraku, paths.zetarakuJson),
        download(SOURCES.aliases, paths.aliasesTsv),
    ])
    log('downloaded zetaraku and alias data')
    const data = JSON.parse(await readFile(paths.zetarakuJson, 'utf8')) as ZetarakuData
    const folders = await listSongFolders(drive, paths.driveRoot)
    log(`listed ${folders.length} song folders`)
    const { rows, report } = await buildSongDb({
        folders,
        songs: data.songs,
        aliases: parseAliases(await readFile(paths.aliasesTsv, 'utf8')),
        romanizer: await createRomanizer(),
    })
    await writeFile(paths.songsJson, JSON.stringify(rows, null, 1))
    log(`wrote ${paths.songsJson}: ${rows.length} songs`)
    return report
}
