import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { ACTIVITY_GROUPS } from '../src/admin/activity.js'
import type { ActivityRow } from '../src/db/activity.js'
import { activityDescription, activityTags, activityTitle, timeFull, timeRelative } from '../src/sonolus/activityView.js'
import { lineDiff } from '../src/sonolus/lineDiff.js'
import { labelled, labelledLocalized, labelledText, literal, localized } from '../src/sonolus/text.js'

const AT = Date.UTC(2026, 11, 19, 6, 0, 0)
const row = (kind: string, detail: Record<string, unknown> = {}, extra: Partial<ActivityRow> = {}): ActivityRow => ({
    id: 1,
    at: new Date(AT),
    actorKind: 'admin',
    kind,
    title: 'the stored sentence',
    detail,
    ok: true,
    finishedAt: new Date(AT),
    ...extra,
})
const lines = (r: ActivityRow) => activityDescription(r).split('\n')
const tagTitles = (r: ActivityRow) => activityTags(r).map((t) => t.title)
const en = (text: string) => localized({ en: text })

describe('activity titles', () => {
    const titles: [string, string][] = [
        ['post.create', '#CREATED:#SEPARATOR_COLON:#POST'],
        ['post.update', '#EDITED:#SEPARATOR_COLON:#POST'],
        ['post.pin', '#PINNED:#SEPARATOR_COLON:#POST'],
        ['post.unpin', '#UNPINNED:#SEPARATOR_COLON:#POST'],
        ['post.delete', '#DELETED:#SEPARATOR_COLON:#POST'],
        ['song.hide', labelledText('#HIDE', en('Song'))],
        ['song.show', labelledText('#SHOW', en('Song'))],
        ['song.edit', labelledText('#EDITED', en('Song'))],
        ['song.reingest', en('Rebuilt: Song')],
        ['level.data', '#UPLOADED:#SEPARATOR_COLON:#LEVEL'],
        ['player.ban', '#BANNED:#SEPARATOR_COLON:#PLAYER'],
        ['player.unban', en('Unbanned: Player')],
        ['replay.delete', '#DELETED:#SEPARATOR_COLON:#REPLAY'],
        ['replay.restore', '#RESTORED:#SEPARATOR_COLON:#REPLAY'],
        ['replay.purge', en('Purged: Replays')],
        ['record.remove', labelledText('#REMOVED', en('Record'))],
        ['board.archive', en('Archived: Leaderboard')],
        ['board.reopen', en('Reopened: Leaderboard')],
        ['catalog.stage', labelledText('#STAGE', en('Catalog'))],
        ['catalog.apply', en('Applied: Catalog')],
        ['catalog.discard', en('Discarded: Catalog')],
        ['catalog.rollback', en('Rolled back: Catalog')],
        ['maintenance', '#MAINTENANCE'],
        ['report.daily', '#REPORT'],
        ['health.change', '#STATUS'],
        ['server.start', en('Server started')],
        ['cleanup', en('Cleanup')],
    ]
    for (const [kind, title] of titles) it(`titles ${kind}`, () => assert.equal(activityTitle(row(kind)), title))
    it('has a title for every kind the log knows', () => {
        const known = new Set(titles.map(([kind]) => kind))
        assert.deepEqual(
            Object.values(ACTIVITY_GROUPS)
                .flat()
                .filter((kind) => !known.has(kind)),
            [],
        )
    })
    it('keeps the stored sentence for a kind it does not know', () =>
        assert.equal(activityTitle(row('something.new', {}, { title: '#odd title' })), literal('#odd title')))
})

describe('activity tags', () => {
    it("puts a daily report's numbers in tags, leaving zero counts out but always the plays", () => {
        const report = (d: Record<string, number>) =>
            row('report.daily', { accepted: 0, rejected: 0, newPlayers: 0, responses5xx: 0, responses4xx: 0, buildFailures: 0, ...d })
        assert.deepEqual(tagTitles(report({ accepted: 117, rejected: 3, newPlayers: 4, responses5xx: 1, responses4xx: 12 })), [
            en('120 plays'),
            en('3 rejected'),
            en('4 new players'),
            en('1 server error'),
        ])
        assert.deepEqual(tagTitles(report({})), [en('0 plays')])
        assert.deepEqual(tagTitles(report({ accepted: 1200, buildFailures: 2 })), [en('1,200 plays'), en('2 build failures')])
    })
    it("counts a catalog run's levels, and an old row's board names", () => {
        const levels = { added: [{}, {}, {}], removed: [{}], unbuildable: [{}], fixed: [], archived: [{}, {}], reopened: [{}] }
        assert.deepEqual(tagTitles(row('catalog.apply', { runId: 'r', levels })), [
            en('3 new levels'),
            en('1 removed'),
            en('1 unbuildable'),
            en('2 boards archived'),
            en('1 board reopened'),
        ])
        assert.deepEqual(tagTitles(row('catalog.apply', { runId: 'r', archived: ['a', 'b'], reopened: [] })), [en('2 boards archived')])
        assert.deepEqual(tagTitles(row('catalog.rollback', { runId: 'r', archived: [], reopened: [] })), [])
    })
    it('marks a staged catalog that needs review', () => {
        const guard = (failed: boolean) => ({ name: 'boards with records archived', failed, detail: 'none' })
        assert.deepEqual(tagTitles(row('catalog.stage', { runId: 'r', guards: [guard(false), guard(true)] })), ['#REVIEWING'])
        assert.deepEqual(tagTitles(row('catalog.stage', { runId: 'r', guards: [guard(false)] })), [en('Built')])
    })
    it("tags a ban's deleted replays and its end, or a permanent one", () => {
        assert.deepEqual(tagTitles(row('player.ban', { until: '2026-12-26 06:00 UTC', deleted: 3 })), [
            en('3 replays deleted'),
            en('Until Dec 26, 2026'),
        ])
        assert.deepEqual(tagTitles(row('player.ban', { until: 'unbanned' })), [en('Permanent')])
    })
    it('tags restored and purged replays', () => {
        assert.deepEqual(tagTitles(row('player.unban', { restored: 2 })), [en('2 replays restored')])
        assert.deepEqual(tagTitles(row('player.unban')), [])
        assert.deepEqual(tagTitles(row('replay.purge', { purged: 12 })), [en('12 replays')])
    })
    it('tags what an edit changed', () => {
        assert.deepEqual(tagTitles(row('song.edit', { changed: ['bgm', 'preview'], boards: ['archived'] })), [
            en('Music'),
            en('Preview'),
            en('Board archived'),
        ])
        assert.deepEqual(tagTitles(row('level.data', { changed: ['data'] })), [en('Data')])
    })
    it("tags a record removal's rating change, only when there was one", () => {
        assert.deepEqual(tagTitles(row('record.remove', { rating: { before: 13210, after: 13105 } })), [en('Rating 13,210 → 13,105')])
        assert.deepEqual(tagTitles(row('record.remove', { rating: { before: 13210, after: 13210 } })), [])
    })
    it("tags the server's version, a health change and a run's job", () => {
        assert.deepEqual(tagTitles(row('server.start', { songs: 1956, version: 'v1.0.4' })), [literal('v1.0.4')])
        assert.deepEqual(tagTitles(row('health.change', { before: 'ok', after: 'warning' })), [en('OK → Warning')])
        assert.deepEqual(tagTitles(row('maintenance', { trigger: 'schedule', job: 'applyStaged' })), [en('Apply staged')])
    })
    it('ends with Running or Failed, and has no kind tag', () => {
        const running = activityTags(row('cleanup', {}, { finishedAt: undefined, ok: undefined }))
        assert.deepEqual(
            running.map((t) => [t.title, t.icon]),
            [[en('Running'), 'clock']],
        )
        const failed = activityTags(row('maintenance', { job: 'update' }, { ok: false }))
        assert.deepEqual(
            failed.map((t) => [t.title, t.icon]),
            [
                [en('Update'), undefined],
                [en('Failed'), 'xMark'],
            ],
        )
        assert.deepEqual(activityTags(row('song.hide')), [])
    })
})

describe('activity descriptions', () => {
    it('shows a post edit as a title change, Marked as new, and a line diff', () =>
        assert.deepEqual(
            lines(
                row('post.update', {
                    before: 'Maintenance on Sunday',
                    after: 'Maintenance on Saturday',
                    markAsNew: true,
                    bodyBefore: 'Down for an hour\non Sunday.\nThanks!',
                    body: 'Down for an hour\non Saturday.\nThanks!',
                }),
            ),
            [
                labelled('#TITLE', 'Maintenance on Sunday → Maintenance on Saturday'),
                en('Marked as new'),
                '',
                '  Down for an hour',
                '- on Sunday.',
                '+ on Saturday.',
                '  Thanks!',
            ],
        ))
    it("shows an old post edit's body without a diff", () =>
        assert.deepEqual(lines(row('post.update', { body: 'New body\nsecond line' })), ['#CONTENT', 'New body', 'second line']))
    it("shows a deleted post's title, the reason, and its body", () =>
        assert.deepEqual(lines(row('post.delete', { title: 'Old news', body: 'Body text', reason: 'Outdated' })), [
            labelled('#TITLE', 'Old news'),
            labelled('#REASON', 'Outdated'),
            '',
            'Body text',
        ]))
    it('names the song, the level and the boards an edit touched', () => {
        assert.deepEqual(lines(row('song.hide', { songTitle: 'Plain Song' })), [labelledLocalized({ en: 'Song' }, 'Plain Song')])
        assert.deepEqual(
            lines(row('song.edit', { songTitle: 'Plain Song', levelLabel: 'Plain Song (Master)', changed: ['bgm'], boards: ['archived'] })),
            [labelledLocalized({ en: 'Song' }, 'Plain Song'), labelledLocalized({ en: 'Board archived' }, 'Plain Song (Master)')],
        )
        assert.deepEqual(lines(row('song.edit', { levelLabel: 'Plain Song (Master)', error: 'no notes' }, { ok: false })), [
            labelled('#LEVEL', 'Plain Song (Master)'),
            labelledLocalized({ en: 'Error' }, 'no notes'),
        ])
    })
    it("shows a board archive's level, board and reason", () =>
        assert.deepEqual(lines(row('board.archive', { levelLabel: 'Plain Song (Master)', board: 42, reason: 'Chart was fixed' })), [
            labelled('#LEVEL', 'Plain Song (Master)'),
            labelledLocalized({ en: 'Board' }, '42'),
            labelled('#REASON', 'Chart was fixed'),
        ]))
    it("shows a ban's player and its end as a time", () => {
        const until = Date.UTC(2026, 11, 26, 6, 0)
        assert.deepEqual(lines(row('player.ban', { playerName: 'Bob#2', until: '2026-12-26 06:00 UTC', reason: 'Cheating' })), [
            labelled('#PLAYER', 'Bob#2'),
            labelledText('#EXPIRATION', timeRelative(until)),
            labelled('#REASON', 'Cheating'),
        ])
        assert.deepEqual(lines(row('player.ban', { playerName: 'Bob#2', until: 'unbanned' })), [
            labelled('#PLAYER', 'Bob#2'),
            en('Until unbanned'),
        ])
    })
    it('keeps what a removed record was, and the rating only when it changed', () => {
        const detail = {
            board: 42,
            level: 'plain-song-master',
            levelLabel: 'Plain Song (Master)',
            playerName: 'Bob#2',
            record: { achievementUnits: 1_005_000, dxScore: 1234, scoredNotes: 500, maxCombo: 400, grade: 'FC' },
            place: { rank: 3, of: 57 },
            rating: { before: 13210, after: 13105 },
        }
        assert.deepEqual(lines(row('record.remove', detail)), [
            labelled('#PLAYER', 'Bob#2'),
            labelled('#LEVEL', 'Plain Song (Master)'),
            labelledLocalized({ en: 'Board' }, '42'),
            '',
            en('Removed record'),
            labelledLocalized({ en: 'Achievement' }, '100.5000% SSS+'),
            labelledLocalized({ en: 'DX score' }, '1234/1500'),
            labelledLocalized({ en: 'Max combo' }, '400'),
            labelled('#GRADE', 'FC'),
            labelledLocalized({ en: 'Place' }, '3rd of 57'),
            '',
            labelled('#RATING', '13,210 → 13,105'),
        ])
        const unchanged = lines(row('record.remove', { ...detail, rating: { before: 13210, after: 13210 } }))
        assert.ok(!unchanged.some((line) => line.startsWith('#RATING')))
    })
    it('prints an old record removal with only its board', () =>
        assert.deepEqual(lines(row('record.remove', { board: 42 }, { target: 'p1' })), [
            labelled('#PLAYER', 'p1'),
            labelledLocalized({ en: 'Board' }, '42'),
        ]))
    it("shows a staged catalog's diff and its checks", () =>
        assert.deepEqual(
            lines(
                row(
                    'catalog.stage',
                    { runId: 'r1', guards: [{ name: 'many levels on new notes', failed: true, detail: '10 levels' }] },
                    { summary: '482 new levels' },
                ),
            ),
            ['482 new levels', labelledLocalized({ en: 'Run' }, 'r1'), '', en('Checks'), '✗ Many levels on new notes: 10 levels'],
        ))
    it("shows an applied catalog's diff and run, and an old row's boards as labelled lines", () => {
        assert.deepEqual(lines(row('catalog.apply', { runId: 'r1', levels: {} }, { summary: '1956 songs' })), [
            '1956 songs',
            labelledLocalized({ en: 'Run' }, 'r1'),
        ])
        assert.deepEqual(lines(row('catalog.apply', { runId: 'r1', archived: ['a', 'b'], reopened: [] }, { summary: 'diff' })), [
            'diff',
            labelledLocalized({ en: 'Run' }, 'r1'),
            labelledLocalized({ en: 'Boards archived' }, 'a, b'),
        ])
    })
    it("shows a daily report's numbers in words", () =>
        assert.deepEqual(
            lines(row('report.daily', { accepted: 117, rejected: 3, newPlayers: 4, responses5xx: 1, responses4xx: 12, buildFailures: 0 })),
            [
                labelledLocalized({ en: 'Plays' }, '120 (117 accepted, 3 rejected)'),
                labelledLocalized({ en: 'New players' }, '4'),
                labelledLocalized({ en: 'Responses' }, '1 server error, 12 client errors'),
                labelledLocalized({ en: 'Build failures' }, '0'),
            ],
        ))
    it("shows a run's trigger, its end as a time, its summary and its last log lines", () =>
        assert.deepEqual(
            lines(row('maintenance', { trigger: 'schedule', job: 'update', log: ['one', '#two'] }, { summary: 'build: 1956 songs' })),
            [
                labelledLocalized({ en: 'Started by' }, 'schedule'),
                labelledText('#TIME', timeFull(AT)),
                '',
                'build: 1956 songs',
                '',
                en('Last log lines'),
                'one',
                literal('#two'),
            ],
        ))
    it("shows a failed cleanup's error, and an older failed row's stored sentence", () => {
        assert.deepEqual(lines(row('cleanup', { trigger: 'schedule', error: 'bucket unreachable' }, { ok: false })), [
            labelledLocalized({ en: 'Started by' }, 'schedule'),
            labelledText('#TIME', timeFull(AT)),
            labelledLocalized({ en: 'Error' }, 'bucket unreachable'),
        ])
        assert.deepEqual(lines(row('cleanup', { trigger: 'schedule' }, { ok: false, title: 'Cleanup failed: bucket unreachable' })), [
            labelledLocalized({ en: 'Started by' }, 'schedule'),
            labelledText('#TIME', timeFull(AT)),
            'Cleanup failed: bucket unreachable',
        ])
    })
    it('repeats no stored sentence for a failure that is only a state: a health drop, a report with errors', () => {
        assert.deepEqual(lines(row('health.change', { before: 'ok', after: 'down' }, { ok: false, summary: 'Database: down' })), [
            'Database: down',
        ])
        assert.ok(!lines(row('report.daily', { accepted: 1, responses5xx: 2 }, { ok: false })).includes('the stored sentence'))
    })
    it('prints values as written, even ones that start with # or hold a colon', () =>
        assert.deepEqual(lines(row('board.reopen', { levelLabel: '#Song: x', board: 1, reason: '#BANNED: test' })), [
            labelled('#LEVEL', '#Song: x'),
            labelledLocalized({ en: 'Board' }, '1'),
            labelled('#REASON', '#BANNED: test'),
        ]))
    it('prints an unknown detail field as key: value, and the stored sentence when nothing else says what happened', () => {
        assert.deepEqual(lines(row('song.show', { songTitle: 'S', extra: { a: 1 } })), [
            labelledLocalized({ en: 'Song' }, 'S'),
            '',
            'extra: {"a":1}',
        ])
        assert.deepEqual(lines(row('replay.purge', { purged: 12 }, { title: '12 deleted replays purged' })), ['12 deleted replays purged'])
    })
})

describe('line diff', () => {
    const body = (n: number, change?: (i: number) => string | undefined) =>
        Array.from({ length: n }, (_, i) => change?.(i) ?? `line ${i}`).join('\n')
    it('is empty for an unchanged text', () => assert.deepEqual(lineDiff('a\nb', 'a\nb'), []))
    it('shows a changed line with two lines of context each side', () =>
        assert.deepEqual(
            lineDiff(
                body(9),
                body(9, (i) => (i === 4 ? 'changed' : undefined)),
            ),
            ['  line 2', '  line 3', '- line 4', '+ changed', '  line 5', '  line 6'],
        ))
    it('splits far-apart changes into hunks with … between', () =>
        assert.deepEqual(
            lineDiff(
                body(20),
                body(20, (i) => (i === 1 ? 'x' : i === 18 ? 'y' : undefined)),
            ),
            ['  line 0', '- line 1', '+ x', '  line 2', '  line 3', '…', '  line 16', '  line 17', '- line 18', '+ y', '  line 19'],
        ))
    it('stops at 40 lines and says how many changed lines are left', () => {
        const diff = lineDiff(
            body(50),
            body(50, (i) => `new ${i}`),
        )
        assert.equal(diff.length, 41)
        assert.equal(diff.at(-1), '… 60 more changed lines')
    })
    it('shows added and removed blank lines', () => assert.deepEqual(lineDiff('a\nb', 'a\n\nb'), ['  a', '+ ', '  b']))
})
