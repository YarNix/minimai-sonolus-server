import type { NoteCounts } from 'sonolus-minimai-engine'

export type FileRef = { id: string; modified: string; ext: string }

export type ChartType = 'std' | 'dx' | 'utage'

export const REGIONS = ['jp', 'intl', 'usa', 'cn'] as const
export type Region = (typeof REGIONS)[number]

export type Chart = {
    slot: number
    inote: number
    name: string
    /** The level as shown in game now (zetaraku's when joined, else adx-convert-db's). */
    level: string
    /** Measured internal level as zetaraku has it (`13.2`); absent when only estimated. */
    internalLevel?: string
    /** Internal level, measured or zetaraku's estimate from the level (`12+` gives 12.6). */
    internalLevelValue?: number
    /** Utage kind such as 【協】, shown in place of the difficulty. */
    label?: string
    /** Where the chart is in the game now, from zetaraku; absent when zetaraku has no sheet for it. */
    regions?: Region[]
    designer?: string
    /** Counted from the chart as served (`countNotes`); absent when the converter could not build it. */
    notes?: NoteCounts
    /** Our counts less zetaraku's official ones, the types that differ only; absent when they match or there are none. */
    notesDiff?: Partial<NoteCounts>
    /** zetaraku's official counts (an STD sheet's null touch as 0); absent when zetaraku has none, as for utage. */
    officialNotes?: NoteCounts
    /** SHA-1 of the level data as served (`levelHash`), count-in included; never decides a board. Absent like `notes`. */
    contentHash?: string
    /** SHA-1 of what the player has to do (`notesHash`): with the scoring rules, which board a play goes on. Absent like `notes`. */
    notesHash?: string
    /** Why the converter rejects the chart; such a chart is kept in the catalog but not served. */
    unbuildable?: string
}

export type { NoteCounts }

export type Song = {
    songKey: string
    zetarakuId: string
    title: string
    artist: string
    designer?: string
    releaseDate?: string
    romanizedTitle?: string
    romanizedArtist?: string
    romanizedDesigner?: string
    communityNames?: string[]
    type?: ChartType
    version?: string
    category?: string
    bpm?: number
    /** zetaraku's cover file name, for its CDN. */
    imageName?: string
    demoSeek?: number
    /** The preview's length in seconds (`&demo_len`); without it, previews are `PREVIEW_SECONDS` long. */
    demoLen?: number
    folderId: string
    /** `cover` is absent when the folder has no bg image; the item then uses zetaraku's cover. */
    files: { maidata: FileRef; track: FileRef; cover?: FileRef }
    addedAt: string
    status: 'available' | 'missing'
    missingSince?: string
    charts: Chart[]
}

export const SCHEMA_VERSION = 1

export type Catalog = {
    schemaVersion: typeof SCHEMA_VERSION
    generatedAt: string
    /** Version labels (`FESTiVAL+`) in release order, for the search form. */
    versions?: string[]
    /** The engine's scoring rules the note counts were made under (`SCORE_RULES_VERSION`); older catalogs lack it. */
    scoreRules?: string
    songs: Song[]
}

/**
 * A chart's slot is its &inote_N's N - 1: Easy (&inote_1) to Re:Master (&inote_6). &inote_7, an utage or custom
 * chart, is slot 6 and has no difficulty name.
 */
export const slotOf = (inote: number) => inote - 1
export const SLOT_NAMES = ['easy', 'basic', 'advanced', 'expert', 'master', 'remaster'] as const
export const SLOT_LABELS = ['Easy', 'Basic', 'Advanced', 'Expert', 'Master', 'Re:Master'] as const
export const TYPE_LABELS: Record<ChartType, string> = { std: 'STD', dx: 'DX', utage: 'Utage' }

/** Utage charts have no difficulty of their own. */
const isSpecial = (song: Pick<Song, 'type'>) => song.type === 'utage'

export const difficultyName = (song: Pick<Song, 'charts' | 'type'>, slot: number) =>
    isSpecial(song) ? 'special' : (SLOT_NAMES[slot] ?? `slot${slot}`)

export const difficultyLabel = (song: Pick<Song, 'charts' | 'type'>, chart: Pick<Chart, 'slot' | 'label'>) =>
    chart.label ?? (isSpecial(song) ? 'Special' : (SLOT_LABELS[chart.slot] ?? `Slot ${chart.slot}`))

/** A level as players name it: `Plain Song (Master)`. */
export const levelLabel = (song: Pick<Song, 'title' | 'charts' | 'type'>, chart: Pick<Chart, 'slot' | 'label'>) =>
    `${song.title} (${difficultyLabel(song, chart)})`

/** The game's categories in its own order (the search form lists them so; others follow). */
export const CATEGORY_ORDER = [
    'POPS＆アニメ',
    'niconico＆ボーカロイド',
    '東方Project',
    'ゲーム＆バラエティ',
    'maimai',
    'オンゲキ＆CHUNITHM',
    '宴会場',
]
