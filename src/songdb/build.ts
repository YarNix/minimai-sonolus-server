// Builds songs.json (adx-convert-db's format, which ingest reads) from AstroDX's Drive and zetaraku's data.
import type { ZetarakuSong } from '../catalog/zetaraku.js'
import type { DriveTree } from '../drive/source.js'
import type { SongRow } from '../ingest/rows.js'
import { type MatchReport, type Pair, type SongFolder, matchFolders } from './match.js'

export type Romanizer = { hasJapanese(text: string): boolean; romanize(text: string): Promise<string> }

export type SongDbReport = MatchReport & { folders: number; rows: number; byHow: Record<string, number> }

/** The song folders under `root` (`drive.root`): one subfolder per game version, song folders in each. */
export const listSongFolders = async (drive: DriveTree, root: string): Promise<SongFolder[]> => {
    const versions = await drive.listSubfolders(root)
    const lists = await Promise.all(
        versions.map(async (v) => (await drive.listSubfolders(v.id)).map((f) => ({ id: f.id, name: f.name, version: v.name }))),
    )
    return lists.flat()
}

/**
 * Community aliases from GCM-bot's `maimai.tsv`: a title, then its aliases, tab separated. Its titles are
 * zetaraku's, except the two songs called Link, which it names apart:
 * - zetaraku `Link` (category maimai) is `Link (maimai)` there
 * - zetaraku `Link (2)` (niconico) is plain `Link` there
 */
export const ALIAS_TITLES: Record<string, string> = { Link: 'Link (maimai)', 'Link (2)': 'Link' }

export const parseAliases = (tsv: string) => {
    const aliases = new Map<string, string[]>()
    for (const line of tsv.split(/\r?\n/)) {
        const [title, ...names] = line.split('\t')
        const kept = names.map((n) => n.trim()).filter(Boolean)
        if (title && kept.length > 0) aliases.set(title, kept)
    }
    return (songId: string) => aliases.get(ALIAS_TITLES[songId] ?? songId)
}

/**
 * The levels of the chart type a folder holds where a song has both: `[DX]` folders the DX sheets, `[ST]`
 * folders the standard ones, and an untagged folder the other type than its tagged sibling: standard beside
 * `[DX]` (`Oshama Scramble!` and `Oshama Scramble! [DX]`, 71 songs), DX beside `[ST]` (`Destr0yer` and
 * `Destr0yer [ST]`, 11 songs; their charts match zetaraku's DX note counts exactly), standard alone. Otherwise
 * whatever the song has; utage songs have one sheet.
 */
const levelsOf = (pair: Pair, pairs: Pair[]) => {
    const sheets = pair.song.sheets
    const both = sheets.some((s) => s.type === 'dx') && sheets.some((s) => s.type === 'std')
    const besideST = () => pairs.some((p) => p !== pair && p.song === pair.song && p.parsed.type === 'std')
    const type = both ? (pair.parsed.type ?? (besideST() ? 'dx' : 'std')) : undefined
    return sheets.filter((s) => !type || s.type === type).map((s) => s.level)
}

/** zetaraku's designers of a song, once each, without its `-` placeholder. */
const designerOf = (song: ZetarakuSong) =>
    [...new Set(song.sheets.map((s) => s.noteDesigner).filter((d): d is string => !!d && d !== '-'))].join(',') || undefined

export const buildSongDb = async (deps: {
    folders: SongFolder[]
    songs: ZetarakuSong[]
    aliases?: (songId: string) => string[] | undefined
    romanizer?: Romanizer
    overrides?: Record<string, string>
}) => {
    const { pairs, report } = matchFolders(deps.folders, deps.songs, deps.overrides)
    const romanized = async (text: string | undefined) =>
        text && deps.romanizer?.hasJapanese(text) ? await deps.romanizer.romanize(text) : undefined

    const rows: SongRow[] = []
    for (const pair of pairs) {
        const { song } = pair
        const designer = designerOf(song)
        const row: SongRow = {
            id: pair.folder.id,
            zetarakuId: song.songId,
            title: pair.parsed.name,
            artist: song.artist ?? '',
            designer,
            releaseDate: song.releaseDate,
            levels: levelsOf(pair, pairs),
            romanizedTitle: await romanized(pair.parsed.name),
            romanizedArtist: await romanized(song.artist),
            romanizedDesigner: await romanized(designer),
            communityNames: deps.aliases?.(song.songId),
        }
        rows.push(Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as SongRow)
    }
    const byHow: Record<string, number> = {}
    for (const p of pairs) byHow[p.how] = (byHow[p.how] ?? 0) + 1
    const full: SongDbReport = { ...report, folders: deps.folders.length, rows: rows.length, byHow }
    return { rows, report: full }
}

/** Kuroshiro, as adx-convert-db romanizes: passport romaji, spaced, with runs of spaces collapsed. */
export const createRomanizer = async (): Promise<Romanizer> => {
    const [{ default: KuroshiroModule }, { default: KuromojiAnalyzer }] = await Promise.all([
        import('kuroshiro'),
        import('kuroshiro-analyzer-kuromoji'),
    ])
    // CommonJS through ESM: the class arrives on `default` of the default export.
    const Kuroshiro = KuroshiroModule.default ?? KuroshiroModule
    const kuroshiro = new Kuroshiro()
    await kuroshiro.init(new KuromojiAnalyzer())
    return {
        hasJapanese: (text) => Kuroshiro.Util.hasJapanese(text),
        romanize: async (text) =>
            (await kuroshiro.convert(text, { to: 'romaji', romajiSystem: 'passport', mode: 'spaced' })).replace(/ {2,}/g, ' '),
    }
}
