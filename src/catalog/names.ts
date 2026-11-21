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

type Identity = Pick<Song, 'zetarakuId' | 'title' | 'folderId' | 'songKey' | 'addedAt'>

/** A song keeps its key when it matches a previous one by (zetarakuId, title), else by folder. */
export const matchPrevious = <T extends Identity>(
    next: Pick<Song, 'zetarakuId' | 'title' | 'folderId'>,
    previous: T[],
): T | undefined =>
    previous.find((p) => p.zetarakuId === next.zetarakuId && p.title === next.title) ??
    previous.find((p) => p.folderId === next.folderId && p.zetarakuId === next.zetarakuId)
