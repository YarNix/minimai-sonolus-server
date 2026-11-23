// Pairs AstroDX's Drive song folders with zetaraku's songs: by name for normal songs, by evidence for utage.
import type { ZetarakuSong } from '../catalog/zetaraku.js'
import { type FolderName, nameKey, parseFolderName, parseUtageEntry } from './names.js'

/**
 * Folders the matcher can't pair by name, by folder name (a re-uploaded folder keeps its entry), mapped to zetaraku's
 * `songId`. `npm run songs:build` reports the entries no longer needed.
 */
export const FOLDER_OVERRIDES: Record<string, string> = {
    // Misspelled folder: カル for クル.
    アンバークロニカル: 'アンバークロニクル',
    // The title spelled out: +♂ is read "Plus Danshi".
    'Plus Danshi (♂)': '+♂',
    // The artist added to tell it from the folder `TRUST`, a different song.
    'Trust (TANO:C)': 'Trust',
    // zetaraku keeps the version note in the title.
    'BOW AND ARROW': 'BOW AND ARROW （アニメ・オープニングver.）',
}

export type SongFolder = { id: string; name: string; version: string }

export type Pair = {
    folder: SongFolder
    parsed: FolderName
    song: ZetarakuSong
    how: 'override' | 'name' | 'ordinal' | 'variant' | 'kind' | 'only one'
}

export type MatchReport = {
    /** Folders no song was found for; each needs a matcher rule or an override. */
    unmatchedFolders: { name: string; version: string; reason: string }[]
    /** zetaraku utage charts (merged with their removed twins) that no folder was paired with. */
    unpairedUtage: string[]
    /** Overrides to remove: the folder or song is gone, or the matcher pairs it the same way by itself. */
    staleOverrides: { name: string; reason: string }[]
    /** Folders whose name and song repeat an earlier folder's; the first is kept. */
    duplicates: { name: string; version: string }[]
}

const isUtage = (song: ZetarakuSong) => song.sheets.some((s) => s.type === 'utage')
const isCurrent = (song: ZetarakuSong) => song.sheets.some((s) => s.level !== '*')

/** One utage chart, which zetaraku may list twice: a removed event's entry and the current one. */
type UtageChart = {
    key: string
    songs: ZetarakuSong[]
    kinds: Set<string>
    ordinals: Set<number>
    variant?: string
}

const commentOf = (song: ZetarakuSong) => song.comment?.replace(/^【[^】]*】/, '').trim() || undefined

/** zetaraku's utage entries grouped into charts. */
const utageCharts = (songs: ZetarakuSong[]) => {
    const charts: UtageChart[] = []
    for (const song of songs) {
        const name = parseUtageEntry(song.songId, song.sheets.find((s) => s.type === 'utage')?.difficulty ?? '')
        // One chart: the same title and comment (`(宴) Garakuta Doll Play (1)` and `[J]Garakuta Doll Play`), or one
        // removed and one current entry of the same kind, number and version (`(宴) Love You` and `[協]Love You`).
        const same = (chart: UtageChart) =>
            chart.key === name.key &&
            (chart.songs.some((s) => commentOf(s) !== undefined && commentOf(s) === commentOf(song)) ||
                chart.songs.every((s) => {
                    const other = parseUtageEntry(s.songId, s.sheets.find((h) => h.type === 'utage')?.difficulty ?? '')
                    return isCurrent(s) !== isCurrent(song) && other.kind === name.kind && other.ordinal === name.ordinal && other.variant === name.variant
                }))
        let chart = charts.find(same)
        if (!chart) charts.push((chart = { key: name.key, songs: [], kinds: new Set(), ordinals: new Set(), variant: name.variant }))
        chart.songs.push(song)
        if (name.kind) chart.kinds.add(name.kind)
        if (name.ordinal !== undefined) chart.ordinals.add(name.ordinal)
    }
    return charts
}

/** The entry rows point to: the current one, whose sheet has a level, before a removed twin. */
const representative = (chart: UtageChart) => chart.songs.find(isCurrent) ?? chart.songs[0]!

/** Pairs an utage folder with one chart of its title, by the first evidence that picks exactly one; never a tie. */
const pairUtage = (parsed: FolderName, charts: UtageChart[]): [UtageChart, Pair['how']] | undefined => {
    const utage = parsed.utage!
    // A buddy chart's two folders (`[1P]`, `[2P]`) both pair with it.
    const tests: [Pair['how'], (c: UtageChart) => boolean][] = [
        // `[宴 NO.3] Garakuta Doll Play` is `(宴) Garakuta Doll Play (3)`.
        ['ordinal', (c) => utage.ordinal !== undefined && c.ordinals.has(utage.ordinal)],
        // `[協] 青春コンプレックス [1P] [EASY]` is `[協]青春コンプレックス（入門編）`.
        ['variant', (c) => c.variant !== undefined && utage.variants.includes(c.variant)],
        // `[覚] 東京リアルワールド` is the 【覚】 chart of that title.
        ['kind', (c) => c.kinds.has(utage.kind)],
        // `[耐] CYCLES` is `[宴]CYCLES`, the title's only chart, though the kinds differ.
        ['only one', () => charts.length === 1],
    ]
    for (const [how, test] of tests) {
        const hits = charts.filter(test)
        if (hits.length === 1) return [hits[0]!, how]
    }
    return undefined
}

/** Pairs each folder with its zetaraku song: an override, else by name, else (utage) by evidence. */
export const matchFolders = (folders: SongFolder[], songs: ZetarakuSong[], overrides: Record<string, string> = FOLDER_OVERRIDES) => {
    const report: MatchReport = { unmatchedFolders: [], unpairedUtage: [], staleOverrides: [], duplicates: [] }
    const normal = songs.filter((s) => !isUtage(s))
    const bySongId = new Map<string, ZetarakuSong>(songs.map((s) => [s.songId, s]))
    const byName = (name: string, field: 'songId' | 'title') => normal.filter((s) => s[field].normalize().trim() === name)
    const byKey = (key: string, field: 'songId' | 'title') => normal.filter((s) => nameKey(s[field]) === key)
    const charts = utageCharts(songs.filter(isUtage))
    const chartsByKey = new Map<string, UtageChart[]>()
    for (const c of charts) chartsByKey.set(c.key, [...(chartsByKey.get(c.key) ?? []), c])
    const paired = new Set<UtageChart>()

    const automatic = (folder: SongFolder, parsed: FolderName): Omit<Pair, 'folder' | 'parsed'> | string => {
        // The exact name before the loose key (case and punctuation ignored), since `TRUST` and `Trust` are different
        // songs; songId before title, since `Link (2)` is a song whose title is `Link`.
        const lookups = [
            () => byName(parsed.plain, 'songId'),
            () => byName(parsed.plain, 'title'),
            () => byKey(parsed.key, 'songId'),
            () => byKey(parsed.key, 'title'),
        ]
        for (const lookup of lookups) {
            const found = lookup()
            if (found.length === 1) return { song: found[0]!, how: 'name' }
            if (found.length > 1) return `several songs named so: ${found.map((s) => s.songId).join(', ')}`
        }
        if (!parsed.utage) return 'no zetaraku song of that name'
        const group = chartsByKey.get(parsed.utage.key) ?? []
        if (group.length === 0) return 'no zetaraku utage chart of that title'
        const hit = pairUtage(parsed, group)
        if (!hit) return `cannot tell apart: ${group.map((c) => c.songs.map((s) => s.songId).join(' = ')).join(' | ')}`
        paired.add(hit[0])
        return { song: representative(hit[0]), how: hit[1] }
    }

    const pairs: Pair[] = []
    const seen = new Set<string>()
    const folderNames = new Set(folders.map((f) => f.name.normalize().trim()))
    for (const folder of folders) {
        const parsed = parseFolderName(folder.name)
        const auto = automatic(folder, parsed)
        const override = overrides[parsed.name]
        let pair: Pair | undefined
        if (override !== undefined) {
            const song = bySongId.get(override)
            if (!song) report.staleOverrides.push({ name: parsed.name, reason: `zetaraku has no song ${override}` })
            else if (typeof auto !== 'string' && auto.song === song) report.staleOverrides.push({ name: parsed.name, reason: 'the matcher pairs it by itself' })
            if (song) pair = { folder, parsed, song, how: 'override' }
        }
        if (!pair && typeof auto !== 'string') pair = { folder, parsed, ...auto }
        if (!pair) {
            report.unmatchedFolders.push({ name: parsed.name, version: folder.version, reason: auto as string })
            continue
        }
        const identity = `${pair.song.songId}\n${parsed.name}`
        if (seen.has(identity)) {
            report.duplicates.push({ name: parsed.name, version: folder.version })
            continue
        }
        seen.add(identity)
        pairs.push(pair)
    }
    for (const name of Object.keys(overrides)) {
        if (!folderNames.has(name)) report.staleOverrides.push({ name, reason: 'no folder of that name' })
    }
    report.unpairedUtage = charts.filter((c) => !paired.has(c)).map((c) => c.songs.map((s) => s.songId).join(' = '))
    return { pairs, report }
}
