import type { SongRow } from './rows.js'

export type Wanted = { zetarakuId: string; title: string }

/** One song per line as `zetarakuId<TAB>title`; blank lines and lines starting with # are ignored. */
export const parseDevSongs = (text: string): Wanted[] =>
    text
        .split(/\r?\n/)
        .filter((line) => line.trim() !== '' && !line.startsWith('#'))
        .map((line) => {
            const [zetarakuId, title] = line.split('\t')
            if (zetarakuId === undefined || title === undefined) throw new Error(`expected "<zetarakuId><TAB><title>": ${line}`)
            return { zetarakuId, title }
        })

export const selectSongs = (rows: SongRow[], wanted: Wanted[]): SongRow[] => {
    const byPair = new Map(rows.map((r) => [`${r.zetarakuId}\t${r.title}`, r]))
    const missing: string[] = []
    const selected = wanted.flatMap((w) => {
        const row = byPair.get(`${w.zetarakuId}\t${w.title}`)
        if (!row) missing.push(`${w.zetarakuId} / ${w.title}`)
        return row ? [row] : []
    })
    if (missing.length > 0) throw new Error(`not in songs.json: ${missing.join('; ')}`)
    return selected
}
