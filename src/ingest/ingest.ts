import { chartDesigner, easyChart, matchCharts, readMaidata, rowInote, songFields } from '../catalog/maidata.js'
import { buildLevelData, countNotes, type LevelData, levelHash, notesHash, SCORE_RULES_VERSION } from 'sonolus-minimai-engine'
import { notesDiffOf, officialNotes } from '../catalog/officialNotes.js'
import { makeLevelName, makeSongKey, matchKnown } from '../catalog/names.js'
import { ratingOf } from '../catalog/search.js'
import { type Catalog, type Chart, type FileRef, REGIONS, SCHEMA_VERSION, SLOT_LABELS, type Song, slotOf } from '../catalog/schema.js'
import { matchSheets, type ZetarakuIndex, type ZetarakuSong } from '../catalog/zetaraku.js'
import type { KnownSong } from '../db/levels.js'
import { type DriveFile, DriveError, type DriveSource } from '../drive/source.js'
import { dataKey } from '../files/keys.js'
import type { SourceCache } from '../files/sources.js'
import { parseFolderName } from '../songdb/names.js'
import type { SongRow } from './rows.js'

export type IngestReportRow = {
    songKey: string
    title: string
    charts: number
    track: string
    demoSeek?: number
    extensions?: string
    warnings: string[]
}

/** How the charts' note counts compare with zetaraku's official ones. */
export type NotesCheck = { exact: number; differs: number; noOfficial: number; unbuildable: number }

export type IngestDeps = {
    drive: DriveSource
    sources: SourceCache
    zetaraku?: ZetarakuIndex
    now?: () => Date
    /** Hears each chart's level data as built, under its data key (to store it). */
    onLevelData?: (key: string, level: LevelData) => Promise<void>
    /** The songs the database knows: a song matching one keeps its key and added date. None without a database. */
    known?: KnownSong[]
}

const fileRef = (file: DriveFile): FileRef => ({
    id: file.id,
    modified: file.modified,
    ext: file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase(),
})

/** The files of a song folder that ingest and the server read. */
export const SOURCE_FILES = { maidata: /^maidata\.txt$/i, track: /^track\.(mp3|ogg|wav)$/i, cover: /^bg\.(png|jpe?g)$/i }

const findFile = (files: DriveFile[], pattern: RegExp) => files.find((f) => pattern.test(f.name))

/**
 * The chart as the server will serve it: its level data, with note counts and hashes. A chart the converter rejects
 * gets why instead.
 */
const builtOf = (
    maidataText: string,
    inote: number,
    bpm: number | undefined,
    warnings: string[],
): { fields: Pick<Chart, 'notes' | 'contentHash' | 'notesHash' | 'unbuildable'>; level?: LevelData } => {
    try {
        const ignored: string[] = []
        const level = buildLevelData(maidataText, inote, bpm, ignored)
        for (const warning of ignored) warnings.push(`&inote_${inote}: ${warning}`)
        return { fields: { notes: countNotes(level.entities), contentHash: levelHash(level), notesHash: notesHash(level) }, level }
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        warnings.push(`&inote_${inote}: the converter cannot build it, so it is hidden (${reason})`)
        return { fields: { unbuildable: reason } }
    }
}

/**
 * Utage folders whose &lv_7 holds a kind that is neither zetaraku's nor their own tag's, by folder name. With
 * those two, they confirm the chart; unconfirmed, it is still taken, with a warning (`matchCharts`).
 */
export const UTAGE_KIND_ALIASES: Record<string, string> = {
    // 騷, wrong form of 騒.
    '[騒] ありきたりな恋の歌 [1P]': '騷',
    '[騒] ありきたりな恋の歌 [2P]': '騷',
    // zetaraku: 【音】.
    '[音] 裏表ラバーズ': '宴',
}

/** zetaraku's kind of an utage song: its sheet's difficulty is the kind in brackets, 【協】. */
const zetarakuKind = (song: ZetarakuSong | undefined) => {
    const difficulty = song?.sheets.find((s) => s.type === 'utage')?.difficulty ?? ''
    return /^【(.+)】$/.exec(difficulty)?.[1]
}

/** The kinds an utage chart's &lv_7 may hold: zetaraku's, the folder's tag (`[協] Love You`), and an alias. */
const utageKinds = (row: SongRow, zSong: ZetarakuSong | undefined): string[] => {
    const kinds = [zetarakuKind(zSong), parseFolderName(row.title).utage?.kind, UTAGE_KIND_ALIASES[row.title]]
    return kinds.filter((kind) => kind !== undefined)
}

/** After this many failed downloads in a row, ingest stops downloading and uses only what is cached. */
export const MAX_FAILED_DOWNLOADS = 5

export const ingestSongs = async (rows: SongRow[], previous: Catalog | undefined, deps: IngestDeps) => {
    const now = (deps.now ?? (() => new Date()))().toISOString()
    const songs: Song[] = []
    const report: IngestReportRow[] = []
    const checked = new Map<Chart, keyof NotesCheck>()
    let failedInARow = 0

    for (const row of rows) {
        const warnings: string[] = []
        const files = await deps.drive.listFolder(row.id)
        const maidataFile = findFile(files, SOURCE_FILES.maidata)
        const trackFile = findFile(files, SOURCE_FILES.track)
        const coverFile = findFile(files, SOURCE_FILES.cover)
        const zSong = deps.zetaraku?.song(row.zetarakuId)
        if (!maidataFile || !trackFile || (!coverFile && !zSong?.imageName)) {
            const missing = [!maidataFile && 'maidata.txt', !trackFile && 'track', !coverFile && 'cover'].filter(Boolean)
            report.push({ songKey: '', title: row.title, charts: 0, track: '', warnings: [`skipped, missing ${missing.join(', ')}`] })
            continue
        }

        const earlier = deps.known && matchKnown({ zetarakuId: row.zetarakuId, title: row.title, folderId: row.id }, deps.known)
        const songKey = earlier?.songKey ?? makeSongKey(row.zetarakuId, row.title, row.romanizedTitle)

        // A download that fails skips the song (keeping its entry in the previous catalog, under its key) instead of
        // ending the run; a rerun continues from the cache.
        let bytes: Buffer | undefined
        let failure = 'Drive kept refusing downloads, so ingest stopped downloading; run it again later'
        if (failedInARow >= MAX_FAILED_DOWNLOADS) {
            bytes = await deps.sources.cached(fileRef(maidataFile))
        } else {
            try {
                bytes = await deps.sources.get(fileRef(maidataFile))
                failedInARow = 0
            } catch (error) {
                if (!(error instanceof DriveError)) throw error
                failedInARow++
                failure = `maidata.txt download failed: ${error.message}`
            }
        }
        if (!bytes) {
            const kept = previous?.songs.find((s) => s.songKey === songKey)
            if (kept && !songs.some((s) => s.songKey === kept.songKey)) songs.push({ ...kept, charts: [...kept.charts] })
            report.push({
                songKey: kept?.songKey ?? '',
                title: row.title,
                charts: kept?.charts.length ?? 0,
                track: '',
                warnings: [kept ? `${failure}; kept the previous entry` : `skipped, ${failure}`],
            })
            continue
        }
        const maidataText = bytes.toString('utf8')
        const maidata = readMaidata(maidataText)
        const matches = matchCharts(row.levels, maidata, utageKinds(row, zSong))
        for (const m of matches)
            if (m.guessed) warnings.push(`level ${row.levels[m.index]}: &lv_${m.inote} holds neither it nor the utage kind`)
        row.levels.forEach((level, index) => {
            if (level && !matches.some((m) => m.index === index))
                warnings.push(`${SLOT_LABELS[slotOf(rowInote(row.levels, index))] ?? 'Utage'} (${level}): no chart in the folder`)
        })
        if (matches.length === 0) {
            report.push({ songKey: '', title: row.title, charts: 0, track: trackFile.name, warnings: ['skipped, no chart matched'] })
            continue
        }

        if (!coverFile) warnings.push('no bg image: cover from zetaraku')
        if (deps.zetaraku && !zSong) warnings.push('not in zetaraku data: no internal level, version or category')
        const sheets = zSong ? matchSheets(row.levels, row.title, zSong) : undefined
        const fields = songFields(maidata)
        const version = sheets?.sheets.find(Boolean)?.version ?? zSong?.version

        const song: Song = {
            songKey,
            zetarakuId: row.zetarakuId,
            title: row.title,
            artist: row.artist,
            designer: row.designer,
            releaseDate: row.releaseDate,
            romanizedTitle: row.romanizedTitle,
            romanizedArtist: row.romanizedArtist,
            romanizedDesigner: row.romanizedDesigner,
            communityNames: row.communityNames,
            type: sheets?.type,
            version: version && deps.zetaraku?.versionLabel(version),
            category: zSong?.category ?? fields.genre,
            bpm: zSong?.bpm ?? fields.wholeBpm,
            imageName: zSong?.imageName,
            demoSeek: fields.demoSeek,
            demoLen: fields.demoLen,
            folderId: row.id,
            files: { maidata: fileRef(maidataFile), track: fileRef(trackFile), cover: coverFile && fileRef(coverFile) },
            addedAt: earlier?.addedAt ?? now,
            status: 'available',
            charts: [],
        }
        // The charts to build: the Easy chart, which no row or zetaraku sheet lists, then the row's levels.
        const easy = easyChart(row.levels, maidata)
        if (easy && !easy.level) warnings.push(`Easy (&inote_${easy.inote}): no &lv_${easy.inote}, so it is left out`)
        const targets = [
            ...(easy?.level ? [{ inote: easy.inote, level: easy.level, sheet: undefined }] : []),
            ...matches.map((m) => {
                const sheet = sheets?.sheets[m.index]
                if (sheets && !sheet) warnings.push(`&inote_${m.inote}: no ${sheets.type} sheet in zetaraku data`)
                // zetaraku gives some utage charts no level (`*`, internal 0); the row's level beats none.
                const level = (sheet && sheet.level !== '*' ? sheet.level : undefined) ?? row.levels[m.index] ?? sheet?.level ?? ''
                return { inote: m.inote, level, sheet }
            }),
        ]
        const levels: [Chart, LevelData][] = []
        song.charts = targets.map(({ inote, level: chartLevel, sheet }) => {
            const known = sheet && sheet.level !== '*' ? sheet : undefined
            const { fields: built, level } = builtOf(maidataText, inote, song.bpm, warnings)
            const notesDiff = built.notes && notesDiffOf(built.notes, sheet?.noteCounts)
            const chart: Chart = {
                slot: slotOf(inote),
                inote,
                name: '',
                level: chartLevel,
                internalLevel: known?.internalLevel ?? undefined,
                internalLevelValue: known?.internalLevelValue,
                label: sheet?.type === 'utage' ? sheet.difficulty : undefined,
                regions: sheet?.regions && REGIONS.filter((r) => sheet.regions?.[r]),
                designer: chartDesigner(maidata, inote),
                ...built,
                notesDiff,
                officialNotes: officialNotes(sheet?.noteCounts),
            }
            checked.set(
                chart,
                !built.notes ? 'unbuildable' : !officialNotes(sheet?.noteCounts) ? 'noOfficial' : notesDiff ? 'differs' : 'exact',
            )
            if (level) levels.push([chart, level])
            return chart
        })
        for (const [chart, level] of levels) await deps.onLevelData?.(dataKey(song, chart), level)
        songs.push(song)
        report.push({
            songKey,
            title: row.title,
            charts: song.charts.length,
            track: trackFile.name,
            demoSeek: song.demoSeek,
            extensions: maidata.feat_ext?.trim() || undefined,
            warnings,
        })
    }

    const kept = dropDuplicateCharts(songs, report)
    kept.sort((a, b) => a.songKey.localeCompare(b.songKey))
    const catalog: Catalog = {
        schemaVersion: SCHEMA_VERSION,
        generatedAt: now,
        versions: deps.zetaraku?.versionLabels(),
        scoreRules: SCORE_RULES_VERSION,
        songs: kept,
    }
    const notesCheck: NotesCheck = { exact: 0, differs: 0, noOfficial: 0, unbuildable: 0 }
    for (const chart of catalog.songs.flatMap((s) => s.charts)) {
        const status = checked.get(chart)
        if (status) notesCheck[status]++
    }
    return { catalog, report, notesCheck }
}

/** Keeps each chart in one song only, dropping songs left without charts. */
const dropDuplicateCharts = (songs: Song[], report: IngestReportRow[]) => {
    // Some utage charts are listed under both (宴) and [協], so two songs share a folder's chart. It stays with
    // the higher rating (a known level over *).
    const owners = new Map<string, { song: Song; chart: Chart }>()
    const remove = (song: Song, chart: Chart, keeper: Song) => {
        song.charts = song.charts.filter((c) => c !== chart)
        report
            .find((r) => r.songKey === song.songKey)
            ?.warnings.push(`&inote_${chart.inote} is the same chart as ${keeper.songKey}; dropped here`)
    }
    for (const song of songs) {
        for (const chart of song.charts) {
            const key = `${song.folderId}#${chart.inote}`
            const owner = owners.get(key)
            if (!owner) {
                owners.set(key, { song, chart })
            } else if (ratingOf(chart) > ratingOf(owner.chart)) {
                remove(owner.song, owner.chart, song)
                owners.set(key, { song, chart })
            } else {
                remove(song, chart, owner.song)
            }
        }
    }
    const kept = songs.filter((s) => s.charts.length > 0)
    for (const song of kept) for (const chart of song.charts) chart.name = makeLevelName(song, chart.slot)
    for (const row of report) if (row.songKey) row.charts = songs.find((s) => s.songKey === row.songKey)!.charts.length
    return kept
}
