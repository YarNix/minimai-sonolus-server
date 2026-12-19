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

/** &inote_2 is Basic, the first of a song row's levels; &inote_7 an utage or custom chart. */
const INOTE_BASIC = 2
const INOTE_UTAGE = 7

/** The &inote_N a song row's level is expected at: Basic to Re:Master by position, else an utage chart's. */
export const rowInote = (levels: unknown[], index: number) => (levels.length > 1 ? index + INOTE_BASIC : INOTE_UTAGE)

/** `index` is the level's position in the song row's levels. */
export type ChartMatch = { index: number; inote: number; guessed: boolean }

/**
 * Pairs each of a song row's levels with its &inote_N chart; `guessed` when it could not be confirmed. `kinds` are the
 * utage kinds (`協`) an utage chart's &lv_N may hold in place of its level, which then confirm it.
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
    if (!level) return []
    // An utage chart: by &lv_N, since the folder may hold several charts; many hold the kind there instead of the
    // level. Else the only chart, or &inote_7.
    const lv = (n: number) => normalizeLevel(maidata[`lv_${n}`] ?? '')
    const confirmed = inotes.find((n) => lv(n) === normalizeLevel(level)) ?? inotes.find((n) => kinds.includes(lv(n)))
    const inote = confirmed ?? (inotes.length === 1 ? inotes[0] : rowInote(levels, 0))
    if (inote === undefined || !inotes.includes(inote)) return []
    return [{ index: 0, inote, guessed: confirmed === undefined }]
}
