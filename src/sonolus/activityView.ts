// How an activity row reads in the app: its title (`Action: Object`), its numbers as tags, and its description.
// All three are worked out from the row's kind, target and detail when it is read, so older rows read the same way;
// the stored title, the sentence the server's own log prints, shows only for kinds this doesn't know or rows that say
// nothing else.
import type { DatabaseTag } from '@sonolus/core'

import { healthName, type Health } from '../admin/status.js'
import type { ActivityRow } from '../db/activity.js'
import { GRADE_LABELS, achievementText, dxText, rankOf } from '../scoring/display.js'
import { lineDiff } from './lineDiff.js'
import { labelled, labelledLocalized, labelledText, literal, localized } from './text.js'

/** A moment as the app shows it, relative to now (`in 5 days`, `2 hours ago`). */
export const timeRelative = (ms: number) => `##TIME_RELATIVE:${ms}`
/** A moment as the app shows it, in full. */
export const timeFull = (ms: number) => `##TIME_FULL:${ms}`

/** English for now; every custom text goes through `localized`, so other languages are added by filling in keys. */
const en = (text: string) => localized({ en: text })
const key = (action: `#${string}`, object: string) => labelledText(action, object)

/** Each kind's title: a Sonolus key wherever one exists, so the app translates it. */
export const ACTIVITY_TITLES: Record<string, string> = {
    'post.create': key('#CREATED', '#POST'),
    'post.update': key('#EDITED', '#POST'),
    'post.pin': key('#PINNED', '#POST'),
    'post.unpin': key('#UNPINNED', '#POST'),
    'post.delete': key('#DELETED', '#POST'),
    // Hide, not Hidden, which would read as a description of the song.
    'song.hide': key('#HIDE', en('Song')),
    'song.show': key('#SHOW', en('Song')),
    'song.edit': key('#EDITED', en('Song')),
    'song.reingest': en('Rebuilt: Song'),
    'level.data': key('#UPLOADED', '#LEVEL'),
    'player.ban': key('#BANNED', '#PLAYER'),
    'player.unban': en('Unbanned: Player'),
    'replay.delete': key('#DELETED', '#REPLAY'),
    'replay.restore': key('#RESTORED', '#REPLAY'),
    'replay.purge': en('Purged: Replays'),
    'record.remove': key('#REMOVED', en('Record')),
    'board.archive': en('Archived: Leaderboard'),
    'board.reopen': en('Reopened: Leaderboard'),
    'catalog.stage': key('#STAGE', en('Catalog')),
    'catalog.apply': en('Applied: Catalog'),
    'catalog.discard': en('Discarded: Catalog'),
    'catalog.rollback': en('Rolled back: Catalog'),
    maintenance: '#MAINTENANCE',
    'report.daily': '#REPORT',
    'health.change': '#STATUS',
    'server.start': en('Server started'),
    cleanup: en('Cleanup'),
}

export const activityTitle = (r: ActivityRow) => ACTIVITY_TITLES[r.kind] ?? literal(r.title)

const number = (n: number) => n.toLocaleString('en-US')
const count = (n: number, one: string, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const str = (value: unknown) => (typeof value === 'string' ? value : undefined)
const list = (value: unknown) => (Array.isArray(value) ? value : [])
const obj = (value: unknown) => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {})

/** A ban's end as stored (`2026-12-26 06:00 UTC`), in milliseconds; undefined for a permanent one. */
const banEnd = (until: unknown) => {
    const text = str(until)
    if (!text || text === 'unbanned') return undefined
    const ms = Date.parse(text.replace(' UTC', 'Z').replace(' ', 'T'))
    return Number.isNaN(ms) ? undefined : ms
}

const EDIT_PARTS: Record<string, string> = { bgm: 'Music', preview: 'Preview', cover: 'Cover', data: 'Data' }
const BOARD_CHANGES: Record<string, string> = { archived: 'Board archived', reopened: 'Board reopened' }
const JOBS: Record<string, string> = {
    update: 'Update',
    build: 'Build',
    applyStaged: 'Apply staged',
    rollback: 'Rollback',
    reingest: 'Rebuild',
}

/** The number tags of a row, from its detail; zero counts are left out. */
const numberTags = (r: ActivityRow): string[] => {
    const d = r.detail
    switch (r.kind) {
        case 'report.daily': {
            const plays = num(d.accepted) + num(d.rejected)
            return [
                count(plays, 'play'),
                ...(num(d.rejected) ? [`${number(num(d.rejected))} rejected`] : []),
                ...(num(d.newPlayers) ? [count(num(d.newPlayers), 'new player')] : []),
                ...(num(d.responses5xx) ? [count(num(d.responses5xx), 'server error')] : []),
                ...(num(d.buildFailures) ? [count(num(d.buildFailures), 'build failure')] : []),
            ]
        }
        case 'catalog.apply':
        case 'catalog.rollback':
        case 'song.reingest': {
            const levels = obj(d.levels)
            const n = (name: string) => list(levels[name]).length || list(d[name]).length
            return [
                ...(n('added') ? [count(n('added'), 'new level')] : []),
                ...(n('removed') ? [`${number(n('removed'))} removed`] : []),
                ...(n('unbuildable') ? [`${number(n('unbuildable'))} unbuildable`] : []),
                ...(n('fixed') ? [`${number(n('fixed'))} fixed`] : []),
                ...(n('archived') ? [`${count(n('archived'), 'board')} archived`] : []),
                ...(n('reopened') ? [`${count(n('reopened'), 'board')} reopened`] : []),
            ]
        }
        case 'catalog.stage':
            return [list(d.guards).some((g) => obj(g).failed === true) ? '#REVIEWING' : 'Built']
        case 'player.ban': {
            const end = banEnd(d.until)
            const until =
                end === undefined
                    ? 'Permanent'
                    : `Until ${new Date(end).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`
            return [...(num(d.deleted) ? [count(num(d.deleted), 'replay') + ' deleted'] : []), ...(d.until === undefined ? [] : [until])]
        }
        case 'player.unban':
            return num(d.restored) ? [`${count(num(d.restored), 'replay')} restored`] : []
        case 'replay.purge':
            return num(d.purged) ? [count(num(d.purged), 'replay')] : []
        case 'song.edit':
        case 'level.data':
            return [
                ...list(d.changed).flatMap((part) => (EDIT_PARTS[String(part)] ? [EDIT_PARTS[String(part)]!] : [])),
                ...list(d.boards).flatMap((change) => (BOARD_CHANGES[String(change)] ? [BOARD_CHANGES[String(change)]!] : [])),
            ]
        case 'record.remove': {
            const rating = obj(d.rating)
            return typeof rating.before === 'number' && typeof rating.after === 'number' && rating.before !== rating.after
                ? [`Rating ${number(rating.before)} → ${number(rating.after)}`]
                : []
        }
        case 'health.change':
            return str(d.before) && str(d.after) ? [`${healthName(d.before as Health)} → ${healthName(d.after as Health)}`] : []
        case 'maintenance':
            return str(d.job) ? [JOBS[d.job as string] ?? String(d.job)] : []
        default:
            return []
    }
}

/** A row's tags: its numbers, then Running or Failed. */
export const activityTags = (r: ActivityRow): DatabaseTag[] => [
    ...(r.kind === 'server.start' && str(r.detail.version) ? [{ title: literal(r.detail.version as string) }] : []),
    // A Sonolus key (`#REVIEWING`) as it is, for the app to translate; the rest are English phrases.
    ...numberTags(r).map((title) => ({ title: title.startsWith('#') ? title : en(title) })),
    ...(r.finishedAt === undefined
        ? [{ title: en('Running'), icon: 'clock' as const }]
        : r.ok === false
          ? [{ title: en('Failed'), icon: 'xMark' as const }]
          : []),
]

/** The lines a post's body shows: its first ten, then `…` when there are more. */
const bodyLines = (body: string) => {
    const all = body.split('\n')
    return [...all.slice(0, 10).map(literal), ...(all.length > 10 ? ['…'] : [])]
}
const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)
/** A catalog check as one line: `✗ Unbuildable charts rising: 0 → 1`. */
export const guardLine = (guard: { name: unknown; failed: unknown; detail: unknown }) =>
    literal(`${guard.failed === true ? '✗' : '✓'} ${titleCase(String(guard.name))}: ${String(guard.detail)}`)
const ordinal = (n: number) => {
    const tens = n % 100
    return `${number(n)}${tens >= 11 && tens <= 13 ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th')}`
}
/** Up to ten names, then how many more. */
const names = (values: unknown[]) =>
    values.length > 10 ? `${values.slice(0, 10).join(', ')} and ${values.length - 10} more` : values.join(', ')

type Described = { blocks: string[][]; uses: string[] }

/** A kind's own blocks, and the detail fields they show (`summary` for the row's summary). */
const describeKind = (r: ActivityRow): Described => {
    const d = r.detail
    const player = labelled('#PLAYER', str(d.playerName) ?? str(d.player) ?? r.target ?? '')
    switch (r.kind) {
        case 'post.create':
        case 'post.delete':
            return {
                blocks: [
                    str(d.title) === undefined ? [] : [labelled('#TITLE', d.title as string)],
                    str(d.body) ? bodyLines(d.body as string) : [],
                ],
                uses: ['title', 'body'],
            }
        case 'post.pin':
        case 'post.unpin':
            return { blocks: [str(d.title) === undefined ? [] : [labelled('#TITLE', d.title as string)]], uses: ['title'] }
        case 'post.update': {
            const first = [
                ...(str(d.before) !== undefined && str(d.after) !== undefined
                    ? [labelled('#TITLE', `${d.before as string} → ${d.after as string}`)]
                    : []),
                ...(d.markAsNew === true ? [en('Marked as new')] : []),
            ]
            const body =
                str(d.body) !== undefined && str(d.bodyBefore) !== undefined
                    ? lineDiff(d.bodyBefore as string, d.body as string).map(literal)
                    : str(d.body)
                      ? ['#CONTENT', ...bodyLines(d.body as string)]
                      : []
            return { blocks: [first, body], uses: ['before', 'after', 'markAsNew', 'body', 'bodyBefore'] }
        }
        case 'song.hide':
        case 'song.show':
            return { blocks: [[labelledLocalized({ en: 'Song' }, str(d.songTitle) ?? r.target ?? '')]], uses: ['songTitle'] }
        case 'song.edit':
        case 'level.data': {
            if (r.ok === false)
                return {
                    blocks: [
                        [
                            labelled('#LEVEL', str(d.levelLabel) ?? r.target ?? ''),
                            ...(str(d.error) ? [labelledLocalized({ en: 'Error' }, d.error as string)] : []),
                        ],
                    ],
                    uses: ['levelLabel', 'error'],
                }
            const where = str(d.levelLabel) ?? r.target ?? ''
            return {
                blocks: [
                    [
                        ...(str(d.songTitle) ? [labelledLocalized({ en: 'Song' }, d.songTitle as string)] : []),
                        ...(r.kind === 'level.data' ? [labelled('#LEVEL', where)] : []),
                        ...list(d.boards).flatMap((change) =>
                            change === 'archived'
                                ? [labelledLocalized({ en: 'Board archived' }, where)]
                                : change === 'reopened'
                                  ? [labelledLocalized({ en: 'Earlier board reopened' }, where)]
                                  : [],
                        ),
                    ],
                ],
                uses: ['songTitle', 'levelLabel', 'changed', 'boards'],
            }
        }
        case 'board.archive':
        case 'board.reopen':
            return {
                blocks: [
                    [
                        labelled('#LEVEL', str(d.levelLabel) ?? r.target ?? ''),
                        ...(d.board === undefined ? [] : [labelledLocalized({ en: 'Board' }, JSON.stringify(d.board))]),
                    ],
                ],
                uses: ['levelLabel', 'board'],
            }
        case 'player.ban': {
            const end = banEnd(d.until)
            return {
                blocks: [
                    [
                        player,
                        ...(end !== undefined
                            ? [labelledText('#EXPIRATION', timeRelative(end))]
                            : d.until === 'unbanned'
                              ? [en('Until unbanned')]
                              : []),
                    ],
                ],
                uses: ['playerName', 'until', 'deleted'],
            }
        }
        case 'player.unban':
            return { blocks: [[player]], uses: ['playerName', 'restored'] }
        case 'replay.delete':
        case 'replay.restore':
            return {
                blocks: [[player, ...(str(d.levelLabel) ? [labelled('#LEVEL', d.levelLabel as string)] : [])]],
                uses: ['playerName', 'player', 'levelLabel'],
            }
        case 'record.remove': {
            const record = obj(d.record)
            const place = obj(d.place)
            const rating = obj(d.rating)
            const units = num(record.achievementUnits)
            const grade = GRADE_LABELS[String(record.grade)]
            return {
                blocks: [
                    [
                        player,
                        ...(str(d.levelLabel) ? [labelled('#LEVEL', d.levelLabel as string)] : []),
                        ...(d.board === undefined ? [] : [labelledLocalized({ en: 'Board' }, JSON.stringify(d.board))]),
                    ],
                    d.record === undefined
                        ? []
                        : [
                              en('Removed record'),
                              labelledLocalized({ en: 'Achievement' }, `${achievementText(units)} ${rankOf(units)}`),
                              labelledLocalized(
                                  { en: 'DX score' },
                                  dxText(num(record.dxScore), typeof record.scoredNotes === 'number' ? record.scoredNotes : undefined),
                              ),
                              labelledLocalized({ en: 'Max combo' }, number(num(record.maxCombo))),
                              ...(grade ? [labelled('#GRADE', grade)] : []),
                              ...(typeof place.rank === 'number' && typeof place.of === 'number'
                                  ? [labelledLocalized({ en: 'Place' }, `${ordinal(place.rank)} of ${number(place.of)}`)]
                                  : []),
                          ],
                    typeof rating.before === 'number' && typeof rating.after === 'number' && rating.before !== rating.after
                        ? [labelled('#RATING', `${number(rating.before)} → ${number(rating.after)}`)]
                        : [],
                ],
                uses: ['playerName', 'level', 'levelLabel', 'board', 'record', 'place', 'rating'],
            }
        }
        case 'catalog.stage':
            return {
                blocks: [
                    [
                        ...(r.summary ? r.summary.split('\n').map(literal) : []),
                        ...(str(d.runId) ? [labelledLocalized({ en: 'Run' }, d.runId as string)] : []),
                    ],
                    list(d.guards).length
                        ? [en('Checks'), ...list(d.guards).map((g) => guardLine(obj(g) as Parameters<typeof guardLine>[0]))]
                        : [],
                ],
                uses: ['summary', 'runId', 'guards'],
            }
        case 'catalog.apply':
        case 'catalog.rollback':
        case 'song.reingest':
            return {
                blocks: [
                    [
                        ...(r.summary ? r.summary.split('\n').map(literal) : []),
                        ...(str(d.runId) ? [labelledLocalized({ en: 'Run' }, d.runId as string)] : []),
                        ...(list(d.archived).length ? [labelledLocalized({ en: 'Boards archived' }, names(list(d.archived)))] : []),
                        ...(list(d.reopened).length ? [labelledLocalized({ en: 'Boards reopened' }, names(list(d.reopened)))] : []),
                    ],
                ],
                uses: ['summary', 'runId', 'folderId', 'levels', 'archived', 'reopened'],
            }
        case 'report.daily':
            return {
                blocks: [
                    [
                        labelledLocalized(
                            { en: 'Plays' },
                            `${number(num(d.accepted) + num(d.rejected))} (${number(num(d.accepted))} accepted, ${number(num(d.rejected))} rejected)`,
                        ),
                        labelledLocalized({ en: 'New players' }, number(num(d.newPlayers))),
                        labelledLocalized(
                            { en: 'Responses' },
                            `${count(num(d.responses5xx), 'server error')}, ${count(num(d.responses4xx), 'client error')}`,
                        ),
                        labelledLocalized({ en: 'Build failures' }, number(num(d.buildFailures))),
                    ],
                ],
                uses: ['accepted', 'rejected', 'newPlayers', 'responses5xx', 'responses4xx', 'buildFailures'],
            }
        case 'server.start':
            return {
                blocks: [d.songs === undefined ? [] : [labelledLocalized({ en: 'Songs' }, number(num(d.songs)))]],
                uses: ['songs', 'version'],
            }
        case 'health.change':
            return { blocks: [r.summary ? r.summary.split('\n').map(literal) : []], uses: ['summary', 'before', 'after'] }
        case 'maintenance':
        case 'cleanup':
            return {
                blocks: [
                    [
                        ...(str(d.trigger) ? [labelledLocalized({ en: 'Started by' }, d.trigger as string)] : []),
                        ...(r.finishedAt ? [labelledText('#TIME', timeFull(r.finishedAt.getTime()))] : []),
                        ...(d.interrupted === true ? [en('Interrupted by a restart')] : []),
                        ...(str(d.error) ? [labelledLocalized({ en: 'Error' }, d.error as string)] : []),
                    ],
                    r.summary ? r.summary.split('\n').map(literal) : [],
                ],
                uses: ['summary', 'trigger', 'job', 'interrupted', 'error'],
            }
        case 'replay.purge':
            return { blocks: [], uses: ['purged'] }
        default:
            return { blocks: [], uses: [] }
    }
}

/** Kinds whose failure said why only in the stored sentence before their error was kept (a run's log is trimmed). */
const REASON_IN_TITLE = new Set(['cleanup', 'maintenance', 'song.edit'])

/** The log lines an activity post shows (a run's last ones). */
const LOG_LINES_SHOWN = 30

/**
 * A row's description, in blocks parted by a blank line: what happened (with the reason), the specifics, any field
 * nothing else shows (`key: value`), and a run's last log lines. The stored sentence when nothing else says anything.
 */
export const activityDescription = (r: ActivityRow) => {
    const { blocks, uses } = describeKind(r)
    const reason = str(r.detail.reason)
    const [first = [], ...rest] = blocks
    // A failed run or refused edit that kept no error of its own (older rows) says why only in its stored sentence.
    const why = r.ok === false && r.detail.error === undefined && REASON_IN_TITLE.has(r.kind) ? [literal(r.title)] : []
    const lead = [...first, ...why, ...(reason ? [labelled('#REASON', reason)] : [])]
    const summary = !uses.includes('summary') && r.summary ? r.summary.split('\n').map(literal) : []
    const shown = new Set([...uses, 'reason', 'log'])
    const unknown = Object.entries(r.detail)
        .filter(([name]) => !shown.has(name))
        .map(([name, value]) => literal(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`))
    const log = list(r.detail.log)
    const tail = log.length ? [en('Last log lines'), ...log.slice(-LOG_LINES_SHOWN).map((line) => literal(String(line)))] : []
    const said = [lead, ...rest, summary].some((block) => block.length > 0)
    return [said ? lead : [literal(r.title)], ...rest, summary, unknown, tail]
        .filter((block) => block.length > 0)
        .map((block) => block.join('\n'))
        .join('\n\n')
}
