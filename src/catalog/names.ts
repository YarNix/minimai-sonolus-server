import { createHash } from 'node:crypto'

import { type Song, difficultyName } from './schema.js'

export const slugify = (text: string, max = 40) => {
    const slug = text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, max)
        .replace(/-+$/g, '')
    return slug || 'song'
}

export const makeSongKey = (zetarakuId: string, title: string, romanizedTitle?: string) => {
    const hash = createHash('sha1').update(`${zetarakuId}\n${title}`).digest('hex').slice(0, 8)
    return `${slugify(romanizedTitle ?? title)}-${hash}`
}

export const makeLevelName = (song: Pick<Song, 'songKey' | 'charts'>, slot: number) =>
    `${song.songKey}-${difficultyName(song, slot)}`

type Identity = Pick<Song, 'zetarakuId' | 'title' | 'folderId'>

/** The known song a song is: the one with its (zetarakuId, title), else the one in its folder with its zetarakuId. */
export const matchKnown = <T extends Identity>(next: Identity, known: T[]): T | undefined =>
    known.find((k) => k.zetarakuId === next.zetarakuId && k.title === next.title) ??
    known.find((k) => k.folderId === next.folderId && k.zetarakuId === next.zetarakuId)
