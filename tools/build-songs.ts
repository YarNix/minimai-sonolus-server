// Builds data/songs.json from AstroDX's Drive and zetaraku's data, as adx-convert-db does, whenever needed.
//
//     npm run songs:build                       # build, print the report
//     npm run songs:build -- --compare          # also compare with adx-convert-db's published songs.json
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { createDrive, loadConfig } from '../src/config.js'
import type { SongRow } from '../src/ingest/rows.js'
import { SOURCES, download, refreshSongData } from '../src/songdb/refresh.js'

const config = loadConfig()
const report = await refreshSongData(config, createDrive(config))

const list = (title: string, lines: string[]) => {
    console.log(`\n${title}: ${lines.length}`)
    for (const line of lines) console.log(`  ${line}`)
}
console.log(`\n${report.folders} folders -> ${report.rows} songs`, report.byHow)
list(
    'Folders without a song',
    report.unmatchedFolders.map((f) => `${f.name}  (${f.version}): ${f.reason}`),
)
list(
    'Current utage charts without a folder (left out)',
    report.unpairedUtage.filter((u) => !u.removed).map((u) => u.songId),
)
list(
    'Removed utage charts without a folder (left out)',
    report.unpairedUtage.filter((u) => u.removed).map((u) => u.songId),
)
list(
    'Stale overrides and folds (src/songdb/match.ts)',
    report.staleOverrides.map((o) => `${o.name}: ${o.reason}`),
)
list(
    'Duplicate folders (first kept)',
    report.duplicates.map((d) => `${d.name}  (${d.version})`),
)

if (process.argv.includes('--compare')) {
    const path = join(tmpdir(), 'adx-convert-db-songs.json')
    await download(SOURCES.adxConvertDb, path)
    const theirs = JSON.parse(await readFile(path, 'utf8')) as SongRow[]
    const ours = JSON.parse(await readFile(config.songsJson, 'utf8')) as SongRow[]
    const key = (r: SongRow) => `${r.id} ${r.zetarakuId}`
    const ourKeys = new Set(ours.map(key))
    const theirKeys = new Set(theirs.map(key))
    const show = (r: SongRow) => `${r.title} -> ${r.zetarakuId}`
    console.log(
        `\nadx-convert-db: ${theirs.length} rows, ours: ${ours.length}, in both: ${ours.filter((r) => theirKeys.has(key(r))).length}`,
    )
    list('Only in ours', ours.filter((r) => !theirKeys.has(key(r))).map(show))
    list('Only in adx-convert-db', theirs.filter((r) => !ourKeys.has(key(r))).map(show))
}
