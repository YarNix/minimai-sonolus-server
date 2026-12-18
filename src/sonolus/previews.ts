// What a shared link previews in chat apps: a title, a description and an image, built from the item itself. Always
// English: a preview has no player language to go by.
import { type LocalizationText, type Srl, localize } from '@sonolus/core'
import type { PostItemModel } from '@sonolus/express'

import type { Playlist } from '../catalog/playlists.js'
import type { Entry } from '../catalog/search.js'
import type { Song } from '../catalog/schema.js'
import type { ListedReplay } from '../db/results.js'
import { totalNotes } from 'sonolus-minimai-engine'

import { GRADE_LABELS, achievementText, dxStars, rankOf } from '../scoring/display.js'
import { CATEGORY_NAMES_INTL } from './localization.js'
import { judgmentTotals } from './replayItem.js'
import type { I18n } from './sonolusText.js'

/** No description leaves the page's own; no image gives the server's, a null one none. Lines are kept: chat apps show them. */
export type Preview = { title: string; description?: string; image?: string | null }

/** Item text as express would send it to an English player, then as the web UI shows it. */
const textOf = (i18n: I18n, text: LocalizationText | undefined) => (text === undefined ? '' : i18n.i18nText(localize(text, 'en', 'en')))

/** A description as express would send it to an English player, each line as the web UI shows it. */
const multilineOf = (i18n: I18n, text: LocalizationText | undefined) =>
    text ? i18n.i18nMultilineText(localize(text, 'en', 'en')) : undefined

const imageOf = (srl: Srl | undefined) => srl?.url ?? undefined

const lines = (...values: (string | false | undefined)[]) => values.filter((line): line is string => Boolean(line)).join('\n')

/** Cut at `limit` characters on a word boundary, `...` added; a single longer word is cut where it reaches the limit. */
export const cropText = (text: string, limit = 200) => {
    if (text.length <= limit) return text
    const cut = text.slice(0, limit)
    const space = cut.search(/\s\S*$/)
    return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}...`
}

/** Category, version and BPM, each left out when missing. The category in English where it has a name. */
const songFacts = (song: Song) => [
    song.category && `Category: ${CATEGORY_NAMES_INTL[song.category] ?? song.category}`,
    song.version && `Version: ${song.version}`,
    song.bpm !== undefined && `BPM: ${song.bpm}`,
]

/** `[13+] Song`: the game's level, then the title. */
const levelTitle = ({ song, chart }: Entry) => `[${chart.level}] ${song.title}`

export const postPreview = (i18n: I18n, details: { item: PostItemModel; description?: LocalizationText }): Preview => {
    const { item } = details
    const tags = item.tags.map((tag) => textOf(i18n, tag.title)).join(', ')
    const body = cropText((multilineOf(i18n, details.description) ?? '').trim())
    return {
        title: textOf(i18n, item.title),
        description: lines(`${textOf(i18n, item.author)}${tags ? ` (${tags})` : ''}`, body),
        image: imageOf(item.thumbnail),
    }
}

export const levelPreview = (entry: Entry, cover: Srl | undefined): Preview => {
    const { song, chart } = entry
    return {
        title: levelTitle(entry),
        description: lines(song.artist, chart.designer, chart.internalLevel && `Level: ${chart.internalLevel}`, ...songFacts(song)),
        image: imageOf(cover),
    }
}

/** One `Level:` line per song, its charts Basic to Re:Master; the facts are the first song's. */
export const playlistPreview = (playlist: Playlist, thumbnail: Srl | undefined): Preview => {
    const [first] = playlist.songs as [Song, ...Song[]]
    const levelLine = (song: Song) =>
        `Level: ${[...song.charts]
            .sort((a, b) => a.slot - b.slot)
            .map((c) => (c.internalLevel ? `${c.level} (${c.internalLevel})` : c.level))
            .join(' / ')}`
    return {
        title: playlist.title,
        description: lines(first.artist, ...playlist.songs.map(levelLine), ...songFacts(first)),
        image: imageOf(thumbnail),
    }
}

/** `FC+ 100.5123% SSS+ 2400 ✧✧`: the clear grade and the stars only when there are some. */
const scoreLine = (units: number, dxScore: number, grade: string | undefined, entry: Entry) => {
    const notes = entry.chart.notes && totalNotes(entry.chart.notes)
    const stars = notes ? dxStars(dxScore, notes) : 0
    return [grade && GRADE_LABELS[grade], achievementText(units), rankOf(units), String(dxScore), stars ? '✧'.repeat(stars) : undefined]
        .filter((part) => part)
        .join(' ')
}

/** The ` |` keeps the score and the counts apart where a platform drops line breaks. */
export const replayPreview = (r: ListedReplay, entry: Entry, cover: Srl | undefined): Preview => {
    const who = `${r.playerName}#${r.playerHandle}'s replay`
    const scored = r.accepted && r.achievementUnits !== undefined && r.dxScore !== undefined
    return {
        title: levelTitle(entry),
        description: scored
            ? lines(
                  who,
                  r.maxCombo !== undefined && `Combo: ${r.maxCombo}`,
                  `${scoreLine(r.achievementUnits!, r.dxScore!, r.grade, entry)} |`,
                  r.judgments && judgmentTotals(r.judgments).join(' / '),
              )
            : lines(who, 'Disqualified'),
        image: imageOf(cover),
    }
}

/** The player's user item title (`name#handle`), and no image. */
export const userPreview = (i18n: I18n, details: { item: { title: LocalizationText }; description?: LocalizationText }): Preview => ({
    title: textOf(i18n, details.item.title),
    description: multilineOf(i18n, details.description),
    image: null,
})

/** Skins, backgrounds, effects, particles and engines. */
export const itemPreview = (
    i18n: I18n,
    details: { item: { title: LocalizationText; thumbnail: Srl }; description?: LocalizationText },
): Preview => ({
    title: textOf(i18n, details.item.title),
    description: multilineOf(i18n, details.description),
    image: imageOf(details.item.thumbnail),
})
