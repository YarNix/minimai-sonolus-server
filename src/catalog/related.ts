// How songs relate, for the level sections: the versions of one song (STD, DX, utage) and the other charts
// by its artist or its chart designer.
import type { Chart, Song } from './schema.js'
import { type Entry, shuffle } from './search.js'

/** The title shared by every version of a song (STD, DX, utage), which groups them. */
export const baseTitle = (song: Pick<Song, 'title' | 'type'>) => {
    // Utage titles lead with their kind (`[蔵] 幻想のサテライト`); only theirs is dropped, as `[X]` is a song.
    const title = song.type === 'utage' ? song.title.replace(/^\[[^\]]*\]\s*/, '') : song.title
    // DX folders and utage variants add tags behind (`幻想のサテライト [DX]`, `[協] 青春コンプレックス [1P] [EASY]`).
    return title.replace(/(\s*\[(DX|1P|2P|EASY|HARD)\])+$/, '')
}

/** The hardest chart: the highest slot (Re:Master before Master), the only chart of an utage song. */
export const hardest = (song: Song): Chart => song.charts.reduce((a, b) => (b.slot > a.slot ? b : a))

/** The song's chart at `slot`, else the closest one (the harder of two as close): Master for Re:Master, Basic for Easy. */
const closest = (song: Song, slot: number): Chart =>
    song.charts.reduce((a, b) => {
        const [da, db] = [Math.abs(a.slot - slot), Math.abs(b.slot - slot)]
        return db < da || (db === da && b.slot > a.slot) ? b : a
    })

const hardestEntry = (song: Song): Entry => ({ song, chart: hardest(song) })

/** No designer named: `-`, an empty name, or none at all. */
const designerOf = (chart: Chart) => (chart.designer && chart.designer !== '-' ? chart.designer : undefined)

export type Related = {
    otherDifficulties: Entry[]
    otherVersions: Entry[]
    sameArtist: Entry[]
    sameDesigner: Entry[]
    random: Entry[]
}

export const SECTION_SIZE = 5

/** Relations over the served entries; built once per catalog. */
export const createRelations = (entries: Entry[]) => {
    const songs = [...new Set(entries.map((e) => e.song))]
    const families = new Map<string, Song[]>()
    for (const song of songs) {
        const key = baseTitle(song)
        families.set(key, [...(families.get(key) ?? []), song])
    }
    const familyOf = (song: Song) => families.get(baseTitle(song)) ?? [song]
    const byTitle = (a: Song, b: Song) => a.title.localeCompare(b.title)

    return {
        familyOf,

        related(entry: Entry, seed: number): Related {
            const { song, chart } = entry
            const family = familyOf(song)
            const others = family.filter((s) => s !== song)
            const utage = others.filter((s) => s.type === 'utage').sort(byTitle)
            const playable = others.filter((s) => s.type !== 'utage').sort(byTitle)

            // Utage: its variants are the other utage charts of the song; its other versions the STD and DX ones.
            const otherDifficulties =
                song.type === 'utage'
                    ? utage.map(hardestEntry)
                    : song.charts
                          .filter((c) => c !== chart)
                          .sort((a, b) => b.slot - a.slot)
                          .map((c) => ({ song, chart: c }))
            const otherVersions =
                song.type === 'utage'
                    ? playable.map(hardestEntry)
                    : [...playable.map((s) => ({ song: s, chart: closest(s, chart.slot) })), ...utage.map(hardestEntry)]

            const inFamily = new Set(family)
            const sameArtist = songs.filter((s) => s.artist === song.artist && !inFamily.has(s))
            const designer = designerOf(chart)
            const sameDesigner = designer ? entries.filter((e) => designerOf(e.chart) === designer && !inFamily.has(e.song)) : []
            return {
                otherDifficulties,
                otherVersions,
                sameArtist: shuffle(sameArtist, seed).slice(0, SECTION_SIZE).map(hardestEntry),
                sameDesigner: shuffle(sameDesigner, seed + 1).slice(0, SECTION_SIZE),
                random: shuffle(
                    songs.filter((s) => s !== song),
                    seed + 2,
                )
                    .slice(0, SECTION_SIZE)
                    .map(hardestEntry),
            }
        },

        /** Random songs, each as its hardest chart; never `except`. */
        randomSongs: (seed: number, except?: Song, count = SECTION_SIZE) =>
            shuffle(
                songs.filter((s) => s !== except),
                seed,
            )
                .slice(0, count)
                .map(hardestEntry),

        /** The newest releases of the versions `inVersions` takes, never utage, each as its hardest chart. */
        releases: (inVersions: (version: string | undefined) => boolean, count = SECTION_SIZE) =>
            songs
                .filter((s) => inVersions(s.version) && s.type !== 'utage')
                .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || byTitle(a, b))
                .slice(0, count)
                .map(hardestEntry),

        /** The newest releases of a version, never utage, each as its hardest chart. */
        newest: (version: string | undefined, count = SECTION_SIZE) =>
            songs
                .filter((s) => s.version === version && s.type !== 'utage')
                .sort((a, b) => (b.releaseDate ?? '').localeCompare(a.releaseDate ?? '') || byTitle(a, b))
                .slice(0, count)
                .map(hardestEntry),
    }
}

export type Relations = ReturnType<typeof createRelations>
