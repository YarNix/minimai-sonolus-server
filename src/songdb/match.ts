// Pairs AstroDX's Drive song folders with zetaraku's songs: by name, else by a hard-coded entry.
import type { ZetarakuSong } from '../catalog/zetaraku.js'
import { type FolderName, nameKey, parseFolderName, parseUtageEntry } from './names.js'

/**
 * Folders the matcher can't pair by name, mapped to zetaraku's `songId`. Keyed by folder name (a re-uploaded folder
 * keeps its entry), or `<version folder>/<name>` where two folders share a name. `npm run songs:build` reports the
 * entries no longer needed.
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

    // Utage charts of one title, numbered on Drive and named by number or difficulty in zetaraku.
    '[宴 NO.1] Garakuta Doll Play': '(宴) Garakuta Doll Play (1)',
    '[宴 NO.2] Garakuta Doll Play': '(宴) Garakuta Doll Play (2)',
    '[宴 NO.3] Garakuta Doll Play': '(宴) Garakuta Doll Play (3)',
    '[宴 NO.4] Garakuta Doll Play': '(宴) Garakuta Doll Play (4)',
    '[宴 NO.5] Garakuta Doll Play': '(宴) Garakuta Doll Play (5)',
    '[宴 NO.1] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (EASY)',
    '[宴 NO.2] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (BASIC)',
    '[宴 NO.3] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (ADVANCED)',
    '[宴 NO.4] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (EXPERT)',
    '[宴 NO.5] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (MASTER)',
    '[宴 NO.6] Wonderland Wars オープニング': '(宴) Wonderland Wars オープニング (Re:MASTER)',
    // Versions: [EASY] is （入門編）, [HARD] is （ヒーロー級）, each in a folder per player.
    '[協] 青春コンプレックス [1P] [EASY]': '[協]青春コンプレックス（入門編）',
    '[協] 青春コンプレックス [2P] [EASY]': '[協]青春コンプレックス（入門編）',
    '[協] 青春コンプレックス [1P] [HARD]': '[協]青春コンプレックス（ヒーロー級）',
    '[協] 青春コンプレックス [2P] [HARD]': '[協]青春コンプレックス（ヒーロー級）',
    // Two removed charts of one title, told apart by kind (【蔵】 お蔵入り, 【光】 スーパーソニック状態！).
    '[蔵] Reach For The Stars': '(宴) Reach For The Stars',
    '[光] Reach For The Stars': '(宴) Reach For The Stars (2)',
    // Old charts whose title zetaraku also lists as a current entry: the folder is the old one.
    '[宴] Oshama Scramble!': '(宴) Oshama Scramble!',
    '[宴] Oshama Scramble! (Cranky Remix)': '(宴) Oshama Scramble! (Cranky Remix)',
    '[宴] セガサターン起動音[H.][Remix]': '(宴) セガサターン起動音[H.][Remix]',
    '[耐] CYCLES': '(宴) CYCLES',
    // Old charts remade as other charts, each remake in its own folder ([甘] in PRiSM PLUS, [習] in CiRCLE PLUS).
    '[撫] スイートマジック': '(宴) スイートマジック',
    '[撫] からくりピエロ': '(宴) からくりピエロ',
    // Two folders of this name: the 2017 chart here, and its 2025 remake in 26. CiRCLE (paired by name).
    '03. GreeN/[蛸] 時空を超えて久しぶり！': '(宴) 時空を超えて久しぶり！',
}

/**
 * Removed utage entries that are the same chart as a current entry: a folder paired with the first is paired with
 * the second, for its kind and level. A remade chart (other notes, often touch notes added) is not folded.
 */
export const UTAGE_FOLDS: Record<string, string> = {
    // The same comment.
    '(宴) Garakuta Doll Play (1)': '[J]Garakuta Doll Play',
    '(宴) Garakuta Doll Play (2)': '[は]Garakuta Doll Play',
    '(宴) Garakuta Doll Play (3)': '[r]Garakuta Doll Play',
    '(宴) Garakuta Doll Play (4)': '[玉]Garakuta Doll Play',
    '(宴) Garakuta Doll Play (5)': '[某]Garakuta Doll Play',
    '(宴) Wonderland Wars オープニング (BASIC)': '[宴]Wonderland Wars　オープニング (BASIC)',
    '(宴) Wonderland Wars オープニング (ADVANCED)': '[宴]Wonderland Wars　オープニング (ADVANCED)',
    '(宴) Wonderland Wars オープニング (EXPERT)': '[宴]Wonderland Wars　オープニング (EXPERT)',
    '(宴) Wonderland Wars オープニング (MASTER)': '[宴]Wonderland Wars　オープニング (MASTER)',
    '(宴) Wonderland Wars オープニング (Re:MASTER)': '[宴]Wonderland Wars　オープニング (Re:MASTER)',
    '(宴) Oshama Scramble!': '[宴]Oshama Scramble!',
    '(宴) Oshama Scramble! (Cranky Remix)': '[宴]Oshama Scramble! (Cranky Remix)',
    '(宴) セガサターン起動音[H.][Remix]': '[宴]セガサターン起動音[H.][Remix]',
    '(宴) CYCLES': '[宴]CYCLES',
    '(宴) 犬日和。(はっぴー歌唱Ver)': '[幸]犬日和。(はっぴー歌唱Ver)',
    // An old 【宴】 chart given its own kind when it came back.
    '(宴) DETARAME ROCK&ROLL THEORY': '[疑]DETARAME ROCK&ROLL THEORY',
}

export type SongFolder = { id: string; name: string; version: string }

export type Pair = {
    folder: SongFolder
    parsed: FolderName
    song: ZetarakuSong
    how: 'override' | 'name' | 'title'
}

export type MatchReport = {
    /** Folders no song was found for; each needs an override. */
    unmatchedFolders: { name: string; version: string; reason: string }[]
    /** zetaraku utage entries no folder was paired with (after folds); they are left out. */
    unpairedUtage: { songId: string; removed: boolean }[]
    /** Overrides and folds to remove: the folder or song is gone, or the matcher pairs it the same way by itself. */
    staleOverrides: { name: string; reason: string }[]
    /** Folders whose name and song repeat an earlier folder's; the first is kept. */
    duplicates: { name: string; version: string }[]
}

const isUtage = (song: ZetarakuSong) => song.sheets.some((s) => s.type === 'utage')
const isCurrent = (song: ZetarakuSong) => song.sheets.some((s) => s.level !== '*')

const groupBy = <T>(items: T[], key: (item: T) => string) => {
    const groups = new Map<string, T[]>()
    for (const item of items) groups.set(key(item), [...(groups.get(key(item)) ?? []), item])
    return groups
}

/** Pairs each folder with its zetaraku song: an override, else by name, else (utage) by title alone. */
export const matchFolders = (
    folders: SongFolder[],
    songs: ZetarakuSong[],
    overrides: Record<string, string> = FOLDER_OVERRIDES,
    folds: Record<string, string> = UTAGE_FOLDS,
) => {
    const report: MatchReport = { unmatchedFolders: [], unpairedUtage: [], staleOverrides: [], duplicates: [] }
    const normal = songs.filter((s) => !isUtage(s))
    const utage = songs.filter(isUtage)
    const bySongId = new Map<string, ZetarakuSong>(songs.map((s) => [s.songId, s]))
    const byName = (name: string, field: 'songId' | 'title') => normal.filter((s) => s[field].normalize().trim() === name)
    const byKey = (key: string, field: 'songId' | 'title') => normal.filter((s) => nameKey(s[field]) === key)
    // An utage entry by kind and title (`[協]Love You`), and by title alone (`(宴) LANCE` for the folder `[覚] LANCE`).
    const utageByName = groupBy(utage, (s) => nameKey(s.songId))
    const utageByTitle = groupBy(utage, (s) => parseUtageEntry(s.songId, '').key)

    const automatic = (parsed: FolderName): Omit<Pair, 'folder' | 'parsed'> | string => {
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
        // `[1P]`/`[2P]` and `[EASY]`/`[HARD]` are left off the title.
        const named = utageByName.get(nameKey(parsed.utage.kind) + parsed.utage.key) ?? []
        if (named.length === 1) return { song: named[0]!, how: 'name' }
        const titled = utageByTitle.get(parsed.utage.key) ?? []
        if (titled.length === 1) return { song: titled[0]!, how: 'title' }
        const several = [...new Set([...named, ...titled])]
        return several.length > 0
            ? `several utage entries: ${several.map((s) => s.songId).join(', ')}`
            : 'no zetaraku utage entry of that title'
    }

    const pairs: Pair[] = []
    const seen = new Set<string>()
    for (const folder of folders) {
        const parsed = parseFolderName(folder.name)
        const auto = automatic(parsed)
        const overrideKey = [`${folder.version}/${parsed.name}`, parsed.name].find((k) => k in overrides)
        let pair: Pair | undefined
        if (overrideKey !== undefined) {
            const song = bySongId.get(overrides[overrideKey]!)
            if (!song) report.staleOverrides.push({ name: overrideKey, reason: `zetaraku has no song ${overrides[overrideKey]}` })
            else if (typeof auto !== 'string' && auto.song === song)
                report.staleOverrides.push({ name: overrideKey, reason: 'the matcher pairs it by itself' })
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

    const paired = new Set(pairs.map((p) => p.song.songId))
    for (const [from, to] of Object.entries(folds)) {
        const target = bySongId.get(to)
        if (!target) report.staleOverrides.push({ name: from, reason: `zetaraku has no song ${to}` })
        else if (!paired.has(from)) report.staleOverrides.push({ name: from, reason: 'no folder is paired with it' })
        else if (paired.has(to)) report.staleOverrides.push({ name: from, reason: `a folder is paired with ${to} itself` })
        else for (const pair of pairs) if (pair.song.songId === from) pair.song = target
    }

    const folderNames = new Set(folders.flatMap((f) => [f.name.normalize().trim(), `${f.version}/${f.name.normalize().trim()}`]))
    for (const name of Object.keys(overrides)) {
        if (!folderNames.has(name)) report.staleOverrides.push({ name, reason: 'no folder of that name' })
    }
    const reached = new Set([...pairs.map((p) => p.song.songId), ...Object.keys(folds).filter((from) => paired.has(from))])
    report.unpairedUtage = utage.filter((s) => !reached.has(s.songId)).map((s) => ({ songId: s.songId, removed: !isCurrent(s) }))
    return { pairs, report }
}
