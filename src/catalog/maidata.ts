export const readMaidata = (text: string): Record<string, string> => {
    const entries: Record<string, string> = {}
    let key: string | undefined
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === '') lines.pop()
    for (const raw of lines) {
        const line = raw.trim()
        if (line.startsWith('&')) {
            const eq = line.indexOf('=')
            key = eq === -1 ? line.slice(1) : line.slice(1, eq)
            entries[key] = eq === -1 ? '' : line.slice(eq + 1)
        } else if (key !== undefined) {
            entries[key] += `\n${line}`
        }
    }
    return entries
}

const num = (value: string | undefined) => {
    if (value === undefined) return undefined
    const parsed = Number.parseFloat(value)
    return Number.isFinite(parsed) ? parsed : undefined
}

/** Charts write `0` (or nothing) for a value they leave unset. */
const positive = (value: number | undefined) => (value !== undefined && value > 0 ? value : undefined)

export const songFields = (maidata: Record<string, string>) => {
    const genre = maidata.genre?.trim()
    return {
        genre: genre || undefined,
        wholeBpm: num(maidata.wholebpm),
        demoSeek: num(maidata.demo_seek),
        demoLen: positive(num(maidata.demo_len)),
    }
}

export const chartDesigner = (maidata: Record<string, string>, inote: number) =>
    maidata[`des_${inote}`]?.trim() || maidata.des?.trim() || undefined

export const inoteNumbers = (maidata: Record<string, string>) =>
    Object.keys(maidata)
        .map((key) => /^inote_(\d+)$/.exec(key))
        .filter((m): m is RegExpExecArray => m !== null && Boolean(maidata[m[0]]?.trim()))
        .map((m) => Number(m[1]))
        .sort((a, b) => a - b)

const normalizeLevel = (level: string) => level.replace(/\s+/g, '')

/** &inote_1 is Easy, which song rows leave out; &inote_2 Basic, the first of their levels; &inote_7 an utage or custom chart. */
const INOTE_EASY = 1
const INOTE_BASIC = 2
const INOTE_UTAGE = 7

/** The &inote_N a song row's level is expected at: Basic to Re:Master by position, else an utage chart's. */
export const rowInote = (levels: unknown[], index: number) => (levels.length > 1 ? index + INOTE_BASIC : INOTE_UTAGE)

/** `index` is the level's position in the song row's levels. */
export type ChartMatch = { index: number; inote: number; guessed: boolean }

/**
 * Pairs each of a song row's levels with its &inote_N chart; `guessed` when it could not be confirmed. `kinds` are the
 * utage kinds (`協`) an utage chart's &lv_7 may hold in place of its level, which then confirm it.
 */
export const matchCharts = (levels: (string | null)[], maidata: Record<string, string>, kinds: string[] = []): ChartMatch[] => {
    const inotes = inoteNumbers(maidata)
    if (levels.length > 1) {
        // Basic to Re:Master by position. Not by &lv_N, which often keeps the rating from when the chart was
        // made and can then point at another difficulty.
        return levels.flatMap((level, index) =>
            level && inotes.includes(rowInote(levels, index)) ? [{ index, inote: rowInote(levels, index), guessed: false }] : [],
        )
    }
    const [level] = levels
    // An utage chart: always &inote_7, as every utage folder has it. Its &lv_7 confirms it, holding the level or, in
    // many folders, the kind.
    if (!level || !inotes.includes(INOTE_UTAGE)) return []
    const lv = normalizeLevel(maidata[`lv_${INOTE_UTAGE}`] ?? '')
    return [{ index: 0, inote: INOTE_UTAGE, guessed: lv !== normalizeLevel(level) && !kinds.includes(lv) }]
}

/**
 * The Easy chart of a song with several levels, when its folder has one (older songs do). Song rows list Basic up, so
 * its level is the chart's own &lv_1; none when the maidata has no &lv_1. A song with one level, an utage song, has
 * none: its chart is &inote_7.
 */
export const easyChart = (levels: unknown[], maidata: Record<string, string>): { inote: number; level?: string } | undefined => {
    if (levels.length <= 1 || !inoteNumbers(maidata).includes(INOTE_EASY)) return undefined
    const level = normalizeLevel(maidata[`lv_${INOTE_EASY}`] ?? '')
    return level ? { inote: INOTE_EASY, level } : { inote: INOTE_EASY }
}
