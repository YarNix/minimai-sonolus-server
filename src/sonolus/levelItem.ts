import type { DatabaseTag, LocalizationText, Srl } from '@sonolus/core'
import type { BackgroundItemModel, LevelItemModel, PlaylistItemModel } from '@sonolus/express'

import type { Playlist } from '../catalog/playlists.js'
import { type Entry, ratingOf } from '../catalog/search.js'
import { type Chart, type Song, TYPE_LABELS, difficultyLabel } from '../catalog/schema.js'
import { totalNotes } from 'sonolus-minimai-engine'
import { type ShownScore, scoreTags } from '../scoring/display.js'
import { BACKGROUND_CONFIGURATION, BACKGROUND_DATA } from '../files/background.js'
import type { SongOverrides } from '../db/overrides.js'
import { type Kind, backgroundKey, bgmKey, coverKey, dataKey, objectName, previewKey } from '../files/keys.js'
import { ACTUAL, NOTE_NAMES, categoryName } from './localization.js'
import { labelled, labelledText, listItem, literal, localized } from './text.js'

export type ItemDeps = {
    engine: string
    /** A built file's SHA-1, once known: items carry it, since the app caches files by hash only. */
    sha1: (kind: Kind, key: string) => string | undefined
    /** Starts building a file (our cover) so that a later listing can serve it with its hash. */
    warm?: (kind: Kind, key: string) => void
    /** Where a cover comes from before ours is built; without a base URL, ours is always served. */
    coverCdns?: { zetaraku?: string }
    /** Pack items a level uses in place of the player's defaults. */
    use?: Partial<Record<'skin' | 'effect' | 'particle', string>>
    /** The bucket object a built file was copied to, if it was. */
    bucketObject?: (kind: string, key: string) => string | undefined
    /** The public address of a bucket object; without it, every file is served from here. */
    bucketUrl?: (object: string) => string
    /** The files an admin put in place of Drive's for a song (music, cover, preview). */
    overrides?: (song: Song) => SongOverrides | undefined
    /** The level data an admin put in place of Drive's for a level (its key). */
    levelData?: (chart: Chart) => string | undefined
}

/** The level data a level serves: an admin's override, else Drive's. */
export const levelDataKey = (song: Song, chart: Chart, deps: Pick<ItemDeps, 'levelData'>) => deps.levelData?.(chart) ?? dataKey(song, chart)

/** The music, cover and preview a song serves: an admin's override, else Drive's. */
const songFiles = (song: Song, deps: ItemDeps) => {
    const o = deps.overrides?.(song)
    return {
        bgm: o?.bgm ?? bgmKey(song),
        cover: o?.cover ?? coverKey(song),
        preview: o?.preview ?? previewKey(song),
        background: o?.background ?? backgroundKey(song),
        coverOverridden: !!o?.cover,
    }
}

const useItem = (item: string | undefined) => (item ? { useDefault: false as const, item } : { useDefault: true as const })

/**
 * Where the app downloads one of our files: its copy in the bucket once it has one, else here (`/files/<object>`,
 * which copies it and redirects to the copy after). The app caches by hash, so a file it has is not fetched again
 * when its address moves to the bucket.
 */
export const fileUrl = (
    deps: Pick<ItemDeps, 'bucketObject' | 'bucketUrl'>,
    kind: string,
    key: string,
    bucketObject = deps.bucketObject?.(kind, key),
) => (bucketObject && deps.bucketUrl ? deps.bucketUrl(bucketObject) : `/files/${objectName(kind, key)}`)

/** One of our files, with its hash once it has been built (until then the app downloads it on each use). */
const fileSrl = (kind: Kind, key: string, deps: ItemDeps): Srl => ({ url: fileUrl(deps, kind, key), hash: deps.sha1(kind, key) })

const externalCover = (song: Song, cdns: ItemDeps['coverCdns'] = {}) =>
    cdns.zetaraku && song.imageName ? `${cdns.zetaraku}/${encodeURIComponent(song.imageName)}` : undefined

/**
 * Our cover once it is built (its hash is known); until then, or when the folder has no bg image,
 * zetaraku's. Without one, our cover is served, built on first request.
 */
export const coverSrl = (song: Song, deps: ItemDeps): Srl => {
    const { cover: key, coverOverridden } = songFiles(song, deps)
    // An admin's cover is ours from the start; zetaraku's would show something else.
    const cdn = coverOverridden ? undefined : externalCover(song, deps.coverCdns)
    if (!key) return { url: cdn ?? null }
    const hash = deps.sha1('level_cover', key)
    if (hash || !cdn) return { url: fileUrl(deps, 'level_cover', key), hash }
    deps.warm?.('level_cover', key)
    return { url: cdn }
}

/** A song's background item name. */
export const BACKGROUND_PREFIX = 'background-'
export const backgroundName = (song: Song) => `${BACKGROUND_PREFIX}${song.songKey}`

const constantSrl = (kind: 'background_data' | 'background_configuration', file: { key: string }): Srl => ({
    url: `/files/${objectName(kind, file.key)}`,
    hash: file.key,
})

/**
 * The song's background, made from its cover, once its image and the cover (its thumbnail) are built: listed only
 * with their hashes, as a file served without one stays on the phone. Until then undefined, and both start building.
 * Its title, subtitle and author are the song's, as its playlist shows them.
 */
export const toBackgroundModel = (song: Song, deps: ItemDeps): BackgroundItemModel | undefined => {
    const { cover, background: image } = songFiles(song, deps)
    if (!image || !cover) return undefined
    const imageHash = deps.sha1('background_image', image)
    const coverHash = deps.sha1('level_cover', cover)
    if (!imageHash) deps.warm?.('background_image', image)
    if (!coverHash) deps.warm?.('level_cover', cover)
    if (!imageHash || !coverHash) return undefined
    return {
        name: backgroundName(song),
        version: 2,
        title: song.title,
        subtitle: song.artist,
        author: song.designer ?? 'Unknown',
        tags: [],
        thumbnail: { url: fileUrl(deps, 'level_cover', cover), hash: coverHash },
        data: constantSrl('background_data', BACKGROUND_DATA),
        image: { url: fileUrl(deps, 'background_image', image), hash: imageHash },
        configuration: constantSrl('background_configuration', BACKGROUND_CONFIGURATION),
    }
}

const tagsOf = (titles: (LocalizationText | undefined)[]): DatabaseTag[] => titles.flatMap((title) => (title ? [{ title }] : []))

/** Chart type and version; the genre and BPM are in the description. */
const songTags = (song: Song) => [song.type && TYPE_LABELS[song.type], song.version]

/** `Version: PRiSM`, `Genre: POPS＆ANIME` (the Japanese category for Japanese players). */
const versionLine = (version: string | undefined) => version && labelled('#VERSION', version)
const genreLine = (category: string | undefined) => {
    if (!category) return undefined
    const name = categoryName(category)
    return name ? labelledText('#GENRE', localized(name)) : labelled('#GENRE', category)
}

/**
 * `Tap: 200` when zetaraku's count is the chart's, `Tap: 200 [actual 210]` when they differ, `Tap: [210]` when
 * zetaraku has none (the bracket is always the chart's own count: what is played and scored).
 */
const countLine = (name: keyof typeof NOTE_NAMES, official: number | undefined, actual: number) =>
    localized({
        en: `${NOTE_NAMES[name].en}: ${countText(official, actual, ACTUAL.en)}`,
        ja: `${NOTE_NAMES[name].ja}: ${countText(official, actual, ACTUAL.ja)}`,
    })
/** `Combo: 200 [actual 210]` under Sonolus's `#COMBO`; the value is localized only when it has the word. */
const comboLine = (official: number | undefined, actual: number) =>
    official === undefined || official === actual
        ? labelled('#COMBO', countText(official, actual, ACTUAL.en))
        : labelledText('#COMBO', localized({ en: countText(official, actual, ACTUAL.en), ja: countText(official, actual, ACTUAL.ja) }))
const countText = (official: number | undefined, actual: number, word: string) =>
    official === undefined ? `[${actual}]` : official === actual ? String(official) : `${official} [${word} ${actual}]`

/**
 * Release date, last update (the chart file's date on Drive), BPM and note counts; then, after an empty
 * line, the romanized title and the community's names for the song. The counts are zetaraku's official ones
 * where the chart has them, with the chart's own (what is played and scored) in brackets where they differ.
 */
export const levelDescription = (song: Song, chart: Chart) => {
    const actual = chart.notes
    const official = chart.officialNotes
    const facts = [
        song.releaseDate && labelled('#PUBLISHED', song.releaseDate),
        labelled('#UPDATE', song.files.maidata.modified.slice(0, 10)),
        versionLine(song.version),
        genreLine(song.category),
        song.bpm !== undefined && `BPM: ${song.bpm}`,
        ...(actual
            ? [
                  comboLine(official && totalNotes(official), totalNotes(actual)),
                  ...(['tap', 'hold', 'slide', 'touch', 'break'] as const).map((type) => countLine(type, official?.[type], actual[type])),
              ]
            : []),
    ].filter((line): line is string => Boolean(line))
    const names = [
        song.romanizedTitle && song.romanizedTitle !== song.title ? literal(song.romanizedTitle) : undefined,
        ...(song.communityNames ?? []).map(listItem),
    ].filter((line): line is string => Boolean(line))
    return [...facts, ...(names.length ? ['', ...names] : [])].join('\n')
}

/** The signed-in player's best by level name, on each level's current board. */
export type Bests = ReadonlyMap<string, ShownScore>

export const toLevelModel = ({ song, chart }: Entry, deps: ItemDeps, bests?: Bests): LevelItemModel => {
    const files = songFiles(song, deps)
    const difficulty = difficultyLabel(song, chart)
    const best = bests?.get(chart.name)
    // The player's best first, as the game shows it (`97.1562% S`, `1438 ✧✧`, `FC`).
    const tags = tagsOf([
        ...(best ? scoreTags(best, chart.notes && totalNotes(chart.notes)) : []),
        difficulty,
        chart.level,
        ...songTags(song),
    ])
    const description = levelDescription(song, chart)
    const background = toBackgroundModel(song, deps)

    return {
        name: chart.name,
        version: 1,
        rating: ratingOf(chart),
        title: song.title,
        artists: song.artist,
        author: chart.designer ?? 'Unknown',
        tags,
        description: description || undefined,
        engine: deps.engine,
        useSkin: useItem(deps.use?.skin),
        useBackground: background ? { useDefault: false, item: background } : { useDefault: true },
        useEffect: useItem(deps.use?.effect),
        useParticle: useItem(deps.use?.particle),
        cover: coverSrl(song, deps),
        bgm: fileSrl('level_bgm', files.bgm, deps),
        preview: files.preview ? fileSrl('level_preview', files.preview, deps) : undefined,
        data: fileSrl('level_data', levelDataKey(song, chart, deps), deps),
    }
}

/** A song as a playlist of its levels, hardest first (Re:Master to Basic). */
/** A playlist: a song's levels, hardest first, or a group's, member by member. */
export const toPlaylistModel = (playlist: Playlist, deps: ItemDeps, bests?: Bests): PlaylistItemModel => {
    const [first] = playlist.songs as [Song, ...Song[]]
    const designers = [...new Set(playlist.songs.map((s) => s.designer).filter((d) => d !== undefined))]
    return {
        name: playlist.name,
        version: 1,
        title: playlist.title,
        subtitle: first.artist,
        author: designers.length > 0 ? designers.join(', ') : 'Unknown',
        tags: tagsOf(songTags(first)),
        levels: playlist.songs.flatMap((song) =>
            [...song.charts].sort((a, b) => b.slot - a.slot).map((chart) => toLevelModel({ song, chart }, deps, bests)),
        ),
        thumbnail: coverSrl(first, deps),
    }
}
