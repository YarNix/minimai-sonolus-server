import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Maintenance } from '../src/admin/maintenance.js'
import { adminPost, catalogLines, describeCleanup, describeJobs, describeMaintenance, maintenanceLog } from '../src/admin/sonolus.js'
import { labelledLocalized, literal, localized, timeFull, timeRelative } from '../src/sonolus/text.js'

const en = (text: string) => localized({ en: text })
const T = (minutes: number) => new Date(Date.UTC(2026, 11, 19, 6, minutes)).toISOString()
const ms = (minutes: number) => Date.UTC(2026, 11, 19, 6, minutes)

describe('the server post item', () => {
    it('is titled and authored with keys, like the status post, with the state as an icon tag', () => {
        const idle = adminPost(new Maintenance(() => []), 0)
        assert.deepEqual([idle.title, idle.author, idle.tags], ['#MAINTENANCE', '#SERVER', [{ title: en('Idle') }]])
        assert.deepEqual(adminPost(new Maintenance(() => []), 0, true).tags, [{ title: en('Idle') }, { title: '#REVIEWING', icon: 'bell' }])
    })
})

describe('the maintenance block', () => {
    it('reads idle, with the last run and the next', () =>
        assert.deepEqual(
            describeMaintenance({
                running: false,
                ok: true,
                trigger: 'schedule',
                startedAt: T(0),
                finishedAt: T(5),
                summary: ['build: 1956 songs'],
                log: [],
                nextRun: T(60),
            }),
            [
                '#MAINTENANCE',
                en('Idle · last run finished'),
                timeRelative(ms(5)),
                labelledLocalized({ en: 'Started by' }, 'schedule'),
                literal('build: 1956 songs'),
                en('Next run'),
                timeRelative(ms(60)),
            ],
        ))
    it('reads running, with its step and when it started', () =>
        assert.deepEqual(describeMaintenance({ running: true, trigger: 'admin a', startedAt: T(0), step: 'build', summary: [], log: [] }), [
            '#MAINTENANCE',
            en('Running · Build'),
            timeRelative(ms(0)),
            labelledLocalized({ en: 'Started by' }, 'admin a'),
            en('No schedule (admin.maintenanceSchedule)'),
        ]))
    it('reads failed, with the step and the error', () =>
        assert.deepEqual(
            describeMaintenance({
                running: false,
                ok: false,
                trigger: 'schedule',
                finishedAt: T(5),
                step: 'apply',
                error: 'bad catalog',
                summary: [],
                log: [],
            }),
            [
                '#MAINTENANCE',
                en('Failed · Apply'),
                timeRelative(ms(5)),
                labelledLocalized({ en: 'Started by' }, 'schedule'),
                labelledLocalized({ en: 'Error' }, 'bad catalog'),
                en('No schedule (admin.maintenanceSchedule)'),
            ],
        ))
    it('reads not run since the server started', () =>
        assert.deepEqual(describeMaintenance({ running: false, summary: [], log: [] }), [
            '#MAINTENANCE',
            en('Not run since the server started'),
            en('No schedule (admin.maintenanceSchedule)'),
        ]))
    it("lists a run's last twelve log lines as written", () => {
        const log = Array.from({ length: 15 }, (_, i) => (i === 14 ? '#last' : `line ${i}`))
        assert.deepEqual(maintenanceLog({ running: false, summary: [], log }), [
            en('Last log lines'),
            ...log.slice(3, 14),
            literal('#last'),
        ])
        assert.deepEqual(maintenanceLog({ running: false, summary: [], log: [] }), [])
    })
})

describe('the cleanup block', () => {
    it('reads idle, with what went and the next run', () =>
        assert.deepEqual(
            describeCleanup({
                running: false,
                ok: true,
                trigger: 'schedule',
                finishedAt: T(5),
                summary: '2 replays deleted',
                nextRun: T(60),
            }),
            [
                en('Cleanup'),
                en('Idle · last run finished'),
                timeRelative(ms(5)),
                labelledLocalized({ en: 'Started by' }, 'schedule'),
                literal('2 replays deleted'),
                en('Next run'),
                timeRelative(ms(60)),
            ],
        ))
    it('reads failed, and without a schedule says when one runs', () =>
        assert.deepEqual(describeCleanup({ running: false, ok: false, trigger: 'admin a', finishedAt: T(5), error: 'disk full' }), [
            en('Cleanup'),
            en('Failed'),
            timeRelative(ms(5)),
            labelledLocalized({ en: 'Started by' }, 'admin a'),
            labelledLocalized({ en: 'Error' }, 'disk full'),
            en('No schedule (admin.cleanupSchedule): one runs a minute after each start'),
        ]))
    it('reads not run since the server started', () =>
        assert.deepEqual(describeCleanup({ running: false, nextRun: T(1) }), [
            en('Cleanup'),
            en('Not run since the server started'),
            en('Next run'),
            timeRelative(ms(1)),
        ]))
})

describe('the queue line', () => {
    it('says when a deploy paused it, and what waits', () => {
        assert.deepEqual(describeJobs({ drained: true, waiting: [] }), [en('Paused for a deploy: no job starts until it ends')])
        assert.deepEqual(describeJobs({ drained: false, waiting: ['cleanup'] }), [labelledLocalized({ en: 'Waiting' }, 'cleanup')])
        assert.deepEqual(describeJobs({ drained: false, waiting: [] }), [])
    })
})

describe('the catalog blocks', () => {
    const diff = {
        newSongs: ['a'],
        removedSongs: [],
        notesChanged: [],
        newLevels: 3,
        addedLevels: [],
        removedLevels: [],
        dataChanged: 0,
        newlyUnbuildable: [],
        fixed: [],
        metadata: [],
    }
    it('show a staged catalog, its checks, and the applied catalogs with when', () =>
        assert.deepEqual(
            catalogLines(
                {
                    runId: 'r2',
                    builtAt: T(10),
                    diff,
                    guards: [
                        { name: 'unbuildable charts rising', failed: true, detail: '0 → 1' },
                        { name: 'many levels on new notes', failed: false, detail: '0 levels' },
                    ],
                },
                [{ runId: 'r1', appliedAt: T(0), songs: 1956 }],
            ),
            [
                [
                    en('Catalog'),
                    en('Staged, waiting for review'),
                    en('Built'),
                    timeRelative(ms(10)),
                    labelledLocalized({ en: 'Run' }, 'r2'),
                    literal('1 new songs, 0 removed; 3 new levels'),
                    literal('0 levels on new notes (0 boards with records archived), 0 with new data on the same notes'),
                    literal('0 newly unbuildable, 0 fixed; 0 songs with new metadata'),
                    literal('✗ Unbuildable charts rising: 0 → 1'),
                    literal('✓ Many levels on new notes: 0 levels'),
                ],
                [en('Applied catalogs'), literal('r1 · 1,956 songs'), timeFull(ms(0))],
            ],
        ))
    it('say when nothing is staged, and leave the applied list out when there is none', () =>
        assert.deepEqual(catalogLines(undefined, []), [[en('Catalog'), en('Nothing staged')], []]))
})
