// Playlists: each song is one, except utage songs of one title, which share one.
// Those are a buddy chart's player folders (`[1P]`, `[2P]`),
// numbered charts (`[宴 NO.1]` to `[宴 NO.6]`),
// and charts of different variants (`[譜]` and `[龍] 好きな惣菜発表ドラゴン`).
import { parseFolderName } from '../songdb/names.js'
import type { Song } from './schema.js'

export type Playlist = {
    /** The item name: a single song's key, or the first member's for a group. */
    name: string
    title: string
    /** In order: a song alone, or a group's members by title (`NO.1` before `NO.2`, `[1P]` before `[2P]`). */
    songs: Song[]
}

/** The title without its kind tag or player and version tags: `[協] Love You [1P]` is `Love You`. */
const bareTitle = (title: string) =>
    title
        .replace(/^\s*\[[^\]]+\]\s*/, '')
        .replace(/(\s*\[(1P|2P|EASY|HARD)\])+\s*$/i, '')
        .trim()

/** A group's title: its members' kind when they share one (`[奏] 洗脳`), else 宴 (`[宴] 好きな惣菜発表ドラゴン`). */
const groupTitle = (songs: Song[]) => {
    const kinds = new Set(songs.map((s) => parseFolderName(s.title).utage?.kind))
    const [kind] = kinds
    return `[${kinds.size === 1 && kind ? kind : '宴'}] ${bareTitle(songs[0]!.title)}`
}

const byTitle = (a: Song, b: Song) => a.title.localeCompare(b.title, 'ja', { numeric: true })

/** The catalog's playlists, and each song's. */
export const groupPlaylists = (songs: Song[]) => {
    const groups = new Map<string, Song[]>()
    const playlists: Playlist[] = []
    for (const song of songs) {
        const utage = song.type === 'utage' ? parseFolderName(song.title).utage : undefined
        if (!utage) {
            playlists.push({ name: song.songKey, title: song.title, songs: [song] })
            continue
        }
        const members = groups.get(utage.key)
        if (members) members.push(song)
        else {
            const group = [song]
            groups.set(utage.key, group)
            // Filled in below once every member is known.
            playlists.push({ name: '', title: '', songs: group })
        }
    }
    for (const playlist of playlists) {
        if (playlist.name) continue
        playlist.songs.sort(byTitle)
        const [first] = playlist.songs
        playlist.name = first!.songKey
        playlist.title = playlist.songs.length > 1 ? groupTitle(playlist.songs) : first!.title
    }
    const bySong = new Map(playlists.flatMap((p) => p.songs.map((s) => [s, p] as const)))
    // Every member's key finds its group, so a link to one song's playlist still opens.
    const byName = new Map(playlists.flatMap((p) => p.songs.map((s) => [s.songKey, p] as const)))
    return { playlists, bySong, byName }
}
