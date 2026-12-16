import type { ChartType, Region } from './schema.js'

/** The parts of zetaraku's maimai `data.json` the catalog reads. */
export type ZetarakuSheet = {
    type: ChartType
    difficulty: string
    level: string
    internalLevel: string | null
    internalLevelValue: number
    version?: string
    regions?: Partial<Record<Region, boolean>>
    noteDesigner?: string | null
    /** Official counts; a value or all of them null when zetaraku has none. */
    noteCounts?: {
        tap: number | null
        hold: number | null
        slide: number | null
        touch: number | null
        break: number | null
        total: number | null
    }
}

export type ZetarakuSong = {
    songId: string
    title: string
    artist?: string
    releaseDate?: string
    comment?: string | null
    category: string
    bpm: number | null
    imageName?: string
    version: string
    sheets: ZetarakuSheet[]
}

export type ZetarakuData = {
    songs: ZetarakuSong[]
    versions: { version: string; abbr: string }[]
}

export type ZetarakuIndex = {
    song(songId: string): ZetarakuSong | undefined
    /** `FESTiVAL PLUS` -> `FESTiVAL+`, `maimaiでらっくす` -> `でらっくす`. */
    versionLabel(version: string): string
    /** Every version's label, oldest first. */
    versionLabels(): string[]
}

export const indexZetaraku = (data: ZetarakuData): ZetarakuIndex => {
    const songs = new Map(data.songs.map((s) => [s.songId, s]))
    const labels = new Map(data.versions.map((v) => [v.version, v.abbr.replace(/\s*\([^)]*\)\s*$/, '')]))
    return {
        song: (songId) => songs.get(songId),
        versionLabel: (version) => labels.get(version) ?? version,
        versionLabels: () => [...labels.values()],
    }
}

const sameLevel = (a: string, b: string) => a.replace(/[?\s]/g, '') === b.replace(/[?\s]/g, '')

export type SheetMatch = { type: ChartType; sheets: (ZetarakuSheet | undefined)[] }

/**
 * Picks the sheets of one of a song's chart types for a row of adx-convert-db, slot by slot.
 * The standard and DX versions share a songId, so the type is the one whose levels agree with
 * the row's most often; on a tie, a title ending in [DX] means DX. Utage sheets fill the row's
 * charted slots in order.
 */
export const matchSheets = (levels: (string | null)[], title: string, song: ZetarakuSong): SheetMatch => {
    const byType = new Map<ChartType, ZetarakuSheet[]>()
    for (const sheet of song.sheets) byType.set(sheet.type, [...(byType.get(sheet.type) ?? []), sheet])

    const utage = byType.get('utage')
    if (utage) {
        const queue = [...utage]
        return { type: 'utage', sheets: levels.map((level) => (level ? queue.shift() : undefined)) }
    }

    const agreement = (type: ChartType) =>
        levels.filter((level, slot) => level && byType.get(type)?.[slot] && sameLevel(byType.get(type)![slot]!.level, level)).length
    const preferred: ChartType = /\[DX\]\s*$/.test(title) ? 'dx' : 'std'
    const types = [...byType.keys()].sort((a, b) => agreement(b) - agreement(a) || Number(b === preferred) - Number(a === preferred))
    const type = types[0] ?? preferred
    const sheets = byType.get(type) ?? []
    return { type, sheets: levels.map((level, slot) => (level ? sheets[slot] : undefined)) }
}
