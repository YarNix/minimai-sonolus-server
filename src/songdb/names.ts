// Names on both sides of the song database: AstroDX's Drive folders and zetaraku's songs.

/**
 * Letters folder names spell differently from zetaraku, folded before comparing.
 * - `KHYMEXA` (Drive) is `KHYMΞXΛ` (zetaraku): Greek capitals written as Latin lookalikes.
 */
const LETTER_FOLDS: Record<string, string> = { ξ: 'e', λ: 'a' }

/**
 * A comparison key: NFKC (full-width to half-width, `～` to `~`), lower case, folded letters, then only
 * letters, digits, math symbols and ♂. Punctuation differs freely between the two sides:
 * - `Re_Unknown X` (Drive; `:` cannot appear in a Drive folder name) is `Re:Unknown X`
 * - `Bad Apple!! feat nomico` (Drive) is `Bad Apple!! feat.nomico`
 * - `ボックスワンターバ～ン` (Drive, full-width tilde) is `ボックスワンターバ〜ン` (wave dash)
 * - `∀` and `Princess♂` keep the symbols that are most of their titles.
 */
export const nameKey = (name: string) =>
    name
        .normalize('NFKC')
        .toLowerCase()
        .replace(/./gu, (c) => LETTER_FOLDS[c] ?? c)
        .replace(/[^\p{L}\p{N}∀-⋿♂]/gu, '')

/** `Oshama Scramble! [DX]` is the DX chart of `Oshama Scramble!`; `[ST]` marks the standard one where both exist. */
const TYPE_SUFFIX = /\s*\[(DX|ST)\]\s*$/

/**
 * Variant tags after an utage folder's title, possibly stacked:
 * - `[協] アカツキアライヴァル [1P]` and `... [2P]`: the two players' charts of one buddy chart
 * - `[協] 青春コンプレックス [1P] [EASY]`: zetaraku's `（入門編）` (EASY) and `（ヒーロー級）` (HARD) versions
 */
const VARIANT_SUFFIX = /\s*\[(1P|2P|EASY|HARD)\]\s*$/i

/**
 * An utage folder: a kind tag, then the title.
 * - `[協] Love You`: kind 協
 * - `[宴 NO.3] Garakuta Doll Play`: kind 宴, the third of several charts with the same title
 * Not every leading bracket is utage: `[X]` and `[HALO]` are whole song titles, and
 * `【東方ニコカラ】秘神マターラ feat.魂音泉【IOSYS】` starts with part of its title.
 */
const UTAGE_FOLDER = /^\s*\[([^\]]+)\]\s*(.+?)\s*$/

export type FolderName = {
    /** The folder name as AstroDX wrote it, which becomes the song's title. */
    name: string
    /** The name without its `[DX]`/`[ST]` tag. */
    plain: string
    /** `plain` as a comparison key. */
    key: string
    type?: 'dx' | 'std'
    /** Set when the name starts with a kind tag; `key` is then the title without tag or variants. */
    utage?: { key: string; kind: string; ordinal?: number; variants: string[] }
}

export const parseFolderName = (raw: string): FolderName => {
    const name = raw.normalize().trim()
    const typed = TYPE_SUFFIX.exec(name)
    const plain = typed ? name.slice(0, typed.index) : name
    const result: FolderName = { name, plain, key: nameKey(plain), type: typed ? (typed[1] === 'DX' ? 'dx' : 'std') : undefined }

    const m = UTAGE_FOLDER.exec(plain)
    if (m) {
        let title = m[2]!
        const variants: string[] = []
        for (let v; (v = VARIANT_SUFFIX.exec(title)); title = title.slice(0, v.index)) variants.unshift(v[1]!.toUpperCase())
        const numbered = /^(.+?)\s+NO\.(\d+)$/.exec(m[1]!.trim())
        result.utage = {
            key: nameKey(title),
            kind: numbered ? numbered[1]! : m[1]!.trim(),
            ordinal: numbered ? Number(numbered[2]) : undefined,
            variants,
        }
    }
    return result
}

/**
 * zetaraku's names for an utage chart's version, mapped to folder variant tags.
 * - `[協]青春コンプレックス（入門編）` is the `[EASY]` folders, `（ヒーロー級）` the `[HARD]` ones.
 */
export const VARIANT_WORDS: Record<string, string> = { 入門編: 'EASY', ヒーロー級: 'HARD' }

/**
 * The game's difficulty order. Old utage entries named after a difficulty are numbered folders:
 * `(宴) Wonderland Wars オープニング (EASY)` ... `(Re:MASTER)` are `[宴 NO.1]` ... `[宴 NO.6] Wonderland Wars オープニング`.
 */
export const DIFFICULTY_ORDER = ['EASY', 'BASIC', 'ADVANCED', 'EXPERT', 'MASTER', 'Re:MASTER']

export type UtageName = {
    key: string
    kind?: string
    ordinal?: number
    variant?: string
}

/**
 * An utage entry of zetaraku: the kind from its sheet (【協】), the title without its tag, and a number
 * or version when it is one of several charts of a title:
 * - `[協]Love You` and the removed `(宴) Love You`: title Love You
 * - `(宴) Garakuta Doll Play (3)`: the third (`[宴 NO.3]` folder)
 * - `(宴) Wonderland Wars オープニング (EXPERT)`: the fourth by difficulty order
 * - `[協]青春コンプレックス（入門編）`: version EASY
 * Only these words count as versions; a song's own parenthesis, as in `(宴) Oshama Scramble! (Cranky Remix)`, stays.
 */
export const parseUtageEntry = (songId: string, difficulty: string): UtageName => {
    let title = songId.normalize().replace(/^\s*[[(（【][^\])）】]+[\])）】]\s*/, '')
    let ordinal: number | undefined
    let variant: string | undefined
    const numbered = /\s*\((\d+)\)\s*$/.exec(title)
    if (numbered) {
        ordinal = Number(numbered[1])
        title = title.slice(0, numbered.index)
    }
    const named = /\s*[（(]([^）)]+)[）)]\s*$/.exec(title)
    const word = named?.[1]
    if (named && word !== undefined && (word in VARIANT_WORDS || DIFFICULTY_ORDER.includes(word))) {
        if (DIFFICULTY_ORDER.includes(word)) ordinal = DIFFICULTY_ORDER.indexOf(word) + 1
        else variant = VARIANT_WORDS[word]
        title = title.slice(0, named.index)
    }
    return { key: nameKey(title), kind: /【(.+)】/.exec(difficulty)?.[1], ordinal, variant }
}
