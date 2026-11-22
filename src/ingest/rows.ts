/** One entry of adx-convert-db's songs.json. */
export type SongRow = {
    id: string
    zetarakuId: string
    title: string
    artist: string
    designer?: string
    releaseDate?: string
    levels: (string | null)[]
    romanizedTitle?: string
    romanizedArtist?: string
    romanizedDesigner?: string
    communityNames?: string[]
}
