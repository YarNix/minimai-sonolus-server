// Stored replays as Sonolus replay items: watched on the level as it is served now, with the level data the replay
// was played on (an archived board's replay too). The app plays the data inside the item, whatever the level's name.
import type { ReplayItemModel } from '@sonolus/express'

import type { Entry } from '../catalog/search.js'
import { totalNotes } from 'sonolus-minimai-engine'
import type { ListedReplay } from '../db/results.js'
import { scoreTags } from '../scoring/display.js'
import { NOTE_KINDS } from '../scoring/validate.js'
import { type Bests, type ItemDeps, fileUrl, toLevelModel } from './levelItem.js'
import { BREAK_INDENT, NOTE_NAMES } from './localization.js'
import { labelled, labelledText, literal, localized, withNote } from './text.js'
import { playerUserItem } from './userItem.js'

/** A replay item is named by its row id: `replay-42`. */
export const replayItemName = (id: number) => `replay-${id}`
/** The replay id in an item name, or undefined for a name that is not one of ours (only the exact form counts). */
export const replayIdOf = (name: string) => {
    const digits = /^replay-([1-9][0-9]{0,15})$/.exec(name)?.[1]
    const id = digits === undefined ? undefined : Number(digits)
    return id !== undefined && Number.isSafeInteger(id) ? id : undefined
}

/**
 * The result screen's columns. A note's row: Critical Perfect | Perfect | Great | Good | Miss, Perfect and Great
 * adding up their kinds. Break has every judgment on its own, over three lines.
 */
const NOTE_COLUMNS = [
    ['CRITICAL_PERFECT'],
    ['HIGH_PERFECT', 'LOW_PERFECT'],
    ['CRITICAL_GREAT', 'HIGH_GREAT', 'LOW_GREAT'],
    ['GOOD'],
    ['MISS', 'unscored'],
]
const BREAK_LINES = [
    [['CRITICAL_PERFECT'], ['HIGH_PERFECT'], ['LOW_PERFECT']],
    [['CRITICAL_GREAT'], ['HIGH_GREAT'], ['LOW_GREAT']],
    [['GOOD'], ['MISS', 'unscored']],
]

/** The result screen's columns added up over every kind of note: critical perfect, perfect, great, good, miss. */
export const judgmentTotals = (byKind: Partial<Record<string, Record<string, number>>>) =>
    NOTE_COLUMNS.map((names) =>
        Object.values(byKind).reduce((total, counts) => total + names.reduce((n, name) => n + (counts?.[name] ?? 0), 0), 0),
    )

/** `Tap: 300 | 20 | 5 | 1 | 0`, one row per kind of note the chart has; break over three lines. */
export const judgmentTable = (byKind: Partial<Record<string, Record<string, number>>>) =>
    NOTE_KINDS.flatMap((kind) => {
        const counts = byKind[kind] ?? {}
        if (!Object.values(counts).some((n) => n > 0)) return []
        const cells = (columns: string[][]) => columns.map((names) => names.reduce((n, name) => n + (counts[name] ?? 0), 0)).join(' | ')
        const label = (text: string) => localized({ en: `${NOTE_NAMES[kind].en}: ${text}`, ja: `${NOTE_NAMES[kind].ja}: ${text}` })
        if (kind !== 'break') return [label(cells(NOTE_COLUMNS))]
        // The second and third lines indented to about under the first's numbers (BREAK_INDENT).
        const [first, second, third] = BREAK_LINES.map(cells)
        const indented = (text: string) => localized({ en: `${BREAK_INDENT.en}${text}`, ja: `${BREAK_INDENT.ja}${text}` })
        return [label(`${first} |`), indented(`| ${second} |`), indented(`| ${third}`)]
    })

/** `Ranking: Disqualified (reason)` for a play kept but not ranked. */
const disqualified = (reason: string | undefined) =>
    labelledText('#RANKING', reason ? withNote('#DISQUALIFIED', literal(reason)) : '#DISQUALIFIED')

/** A deleted replay's first lines (only moderators see one): when, and why. */
const deletedLines = (r: ListedReplay) =>
    r.deleted
        ? [
              labelledText('#DELETED', `##TIME_FULL:${r.deleted.at.getTime()}`),
              ...(r.deleted.reason ? [labelledText('#REASON', literal(r.deleted.reason))] : []),
          ]
        : []

export const replayDescription = (r: ListedReplay) => {
    // Shown in the viewer's own time zone and format.
    const played = labelledText('#CREATED', `##TIME_FULL:${r.createdAt.getTime()}`)
    if (!r.accepted) return [...deletedLines(r), played, disqualified(r.reason)].join('\n')
    return [
        ...deletedLines(r),
        played,
        r.maxCombo !== undefined ? labelled('#COMBO', r.maxCombo) : undefined,
        r.endedByChallenge ? 'Life Challenge ended the play' : undefined,
        ...(r.judgments ? ['', ...judgmentTable(r.judgments)] : []),
    ]
        .filter((line) => line !== undefined)
        .join('\n')
}

/** `bests` are the viewer's, shown on the replay's level as on any level item. */
export const toReplayModel = (r: ListedReplay, entry: Entry, deps: ItemDeps, bests?: Bests): ReplayItemModel => {
    const { song, chart } = entry
    const score = r.accepted && r.achievementUnits !== undefined && r.dxScore !== undefined && r.grade !== undefined
    const tags = score
        ? scoreTags({ achievementUnits: r.achievementUnits!, dxScore: r.dxScore!, grade: r.grade! }, chart.notes && totalNotes(chart.notes))
        : ['#DISQUALIFIED']
    return {
        name: replayItemName(r.id),
        version: 1,
        title: song.title,
        subtitle: song.artist,
        author: `${r.playerName}#${r.playerHandle}`,
        authorUser: playerUserItem({ id: r.playerId, name: r.playerName, handle: r.playerHandle }),
        tags: [...(r.deleted ? [{ title: '#DELETED', icon: 'delete' as const }] : []), ...tags.map((title) => ({ title }))],
        description: replayDescription(r),
        level: {
            ...toLevelModel(entry, deps, bests),
            data: { url: fileUrl(deps, 'level_data', r.levelDataKey, r.bucketObjects.levelData), hash: r.levelDataHash },
        },
        data: { url: fileUrl(deps, 'replay_data', r.dataKey, r.bucketObjects.data), hash: r.dataHash },
        configuration: {
            url: fileUrl(deps, 'replay_configuration', r.configurationKey, r.bucketObjects.configuration),
            hash: r.configurationHash,
        },
    }
}
