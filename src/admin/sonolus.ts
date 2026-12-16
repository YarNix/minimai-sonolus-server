// The admin's view in the Sonolus app, shown only to signed-in players allowed it (src/admin/permissions.ts): a post with the
// maintenance status and buttons to act on it, and on a level, hiding or showing its song.
import type { DatabaseTag } from '@sonolus/core'
import type { PostItemModel, ServerFormsModel } from '@sonolus/express'

import type { StaffOnly } from '../catalog/search.js'
import { NOTES_DIFF, UNBUILDABLE } from '../sonolus/localization.js'
import { type CatalogDiff, type Guard, describeCatalogDiff } from './catalogUpdate.js'
import { editForm } from './edit.js'
import type { Cleanup, CleanupStatus, Jobs, JobsStatus } from './jobs.js'
import type { Maintenance, MaintenanceStatus } from './maintenance.js'
import type { SessionStore } from './sessions.js'

/** The catalog update's state for the server post: the staged build, the applied catalogs to roll back to. */
export type CatalogAdmin = {
    staged: () => Promise<{ runId: string; builtAt: string; diff: CatalogDiff; guards: Guard[] } | undefined>
    applied: () => Promise<{ runId: string; appliedAt: string; songs: number }[]>
    discard: () => Promise<void>
}

export type SonolusAdminDeps = {
    sessions: SessionStore
    catalog?: CatalogAdmin
    /** Sonolus user ids (64 hex characters, `admin.userIds`) who count as `admin` on top of their roles. */
    adminIds: ReadonlySet<string>
    maintenance: Maintenance
    /** The queue maintenance and cleanup run on: the post says when a deploy drained it. */
    jobs?: Jobs
    /** The cleanup runs (with a database): the post shows them, and runs one. */
    cleanup?: Cleanup
    reloadCatalog: () => Promise<number>
    /** Hears each change an admin makes from the app (who, what). */
    log?: (line: string) => void
}

export const ADMIN_POST = 'maintenance'

const reason = {
    name: '#REASON',
    required: false,
    type: 'textArea' as const,
    def: '',
    placeholder: '#REASON',
    limit: 500,
    shortcuts: [] as string[],
}

/** Roll back: the applied catalogs to choose from, by run id (the details give the values; parsing reads text). */
export const rollbackForm = (applied: { runId: string; appliedAt: string; songs: number }[] = []) => ({
    title: { en: 'Roll back' },
    icon: 'restore' as const,
    description: {
        en: 'Apply an earlier catalog again. Boards archived by the newer one reopen where the notes match (not boards an admin archived).',
    },
    requireConfirmation: true,
    options: {
        runId: applied.length
            ? {
                  name: { en: 'Catalog' },
                  required: true,
                  type: 'select' as const,
                  def: applied[0]!.runId,
                  values: Object.fromEntries(applied.map((a) => [a.runId, { en: `${a.runId}, ${a.songs} songs` }])),
              }
            : {
                  name: { en: 'Catalog' },
                  required: true,
                  type: 'text' as const,
                  def: '',
                  placeholder: { en: 'Run id' },
                  limit: 64,
                  shortcuts: [] as string[],
              },
    },
})

export const ADMIN_ACTIONS = {
    run: {
        title: { en: 'Run update' },
        icon: 'advanced',
        description: {
            en: 'Refresh the song data and build the catalog. Build only stages it for review; Build and apply serves it at once.',
        },
        requireConfirmation: true,
        options: {
            mode: {
                name: { en: 'Then' },
                required: false,
                type: 'select',
                def: 'build',
                values: { build: { en: 'Build only (review)' }, apply: { en: 'Build and apply' } },
            },
        },
    },
    cleanup: {
        title: { en: 'Run cleanup now' },
        icon: 'delete',
        description: {
            en: 'Delete old replays, expired sessions and stale uploads, and the files nothing uses. After a maintenance running, if one is.',
        },
        requireConfirmation: true,
        options: {},
    },
    applyStaged: {
        title: { en: 'Apply staged' },
        icon: 'check',
        description: { en: 'Record the staged catalog, settle its boards and serve it.' },
        requireConfirmation: true,
        options: {},
    },
    discardStaged: { title: { en: 'Discard staged' }, icon: 'delete', requireConfirmation: true, options: { reason } },
    rollback: rollbackForm(),
    reload: {
        title: { en: 'Reload catalog' },
        icon: 'settings',
        description: { en: 'Serve catalog.json as it is on disk now.' },
        requireConfirmation: true,
        options: {},
    },
} satisfies ServerFormsModel

/**
 * On a level, for admins: hide or show its song, every difficulty of it (scores are kept either way), and replace its
 * music, cover or preview (the form each level fills in with the song's files).
 */
export const LEVEL_ACTIONS = {
    edit: editForm(),
    hide: {
        title: '#HIDE',
        icon: 'hide',
        description: {
            en: 'Hides every difficulty of this song from lists and search, and refuses plays of it. Scores are kept. Find it again in the Hidden search.',
            ja: 'この曲の全難易度を一覧と検索から隠し、プレイの送信を受け付けません。スコアは残ります。「非表示」検索で見つけられます。',
        },
        requireConfirmation: true,
        options: {},
    },
    show: {
        title: '#SHOW',
        icon: 'show',
        description: { en: 'Serves every difficulty of this song again.', ja: 'この曲の全難易度を再び公開します。' },
        requireConfirmation: true,
        options: {},
    },
    archiveBoard: {
        title: { en: 'Archive Board', ja: 'ランキングをアーカイブ' },
        icon: 'lock',
        description: {
            en: "Archives this level's board with its records. Plays then start a new board; Reopen Board undoes it while no new board has been played.",
            ja: 'このレベルのランキングを記録ごとアーカイブします。以降のプレイは新しいランキングに入ります。',
        },
        requireConfirmation: true,
        options: {
            reason: { name: '#REASON', required: false, type: 'textArea', def: '', placeholder: '#REASON', limit: 500, shortcuts: [] },
        },
    },
    reingest: {
        title: { en: 'Re-ingest song', ja: '楽曲を再取り込み' },
        icon: 'restore',
        description: { en: "Build this song's folder on Drive again and serve it, without waiting for the weekly update." },
        requireConfirmation: true,
        options: {},
    },
    reopenBoard: {
        title: { en: 'Reopen Board', ja: 'ランキングを再開' },
        icon: 'unlock',
        description: { en: 'Opens the board you archived again, with its records.', ja: 'アーカイブしたランキングを記録ごと再開します。' },
        requireConfirmation: true,
        options: {},
    },
} satisfies ServerFormsModel

/** The tags in front of an item only admins and moderators see: Hidden, Unbuildable, Notes Diff. */
export const staffTags = (w: StaffOnly & { notesDiff?: boolean }): DatabaseTag[] => [
    ...(w.hidden ? [{ title: { en: 'Hidden', ja: '非表示' }, icon: 'hide' as const }] : []),
    ...(w.unbuildable ? [{ title: UNBUILDABLE, icon: 'xMark' as const }] : []),
    ...(w.notesDiff ? [{ title: NOTES_DIFF, icon: 'warning' as const }] : []),
]

export const describeMaintenance = (s: MaintenanceStatus) =>
    [
        s.running
            ? `Running since ${s.startedAt} (${s.trigger}), now: ${s.step}`
            : s.finishedAt
              ? `Last run ${s.ok ? 'finished' : 'FAILED'} ${s.finishedAt} (${s.trigger})`
              : 'Not run since the server started',
        s.error ? `Error: ${s.error}` : undefined,
        ...s.summary,
        s.nextRun ? `Next scheduled run: ${s.nextRun}` : 'No schedule (admin.maintenanceSchedule)',
        s.log.length ? `\nLast log lines:\n${s.log.slice(-12).join('\n')}` : undefined,
    ]
        .filter(Boolean)
        .join('\n')

export const describeCleanup = (s: CleanupStatus) =>
    [
        s.running
            ? `Cleanup running since ${s.startedAt} (${s.trigger})`
            : s.finishedAt
              ? `Cleanup last ${s.ok ? 'finished' : 'FAILED'} ${s.finishedAt} (${s.trigger}): ${s.error ?? s.summary}`
              : 'Cleanup not run since the server started',
        s.nextRun
            ? `Next scheduled cleanup: ${s.nextRun}`
            : 'No cleanup schedule (admin.cleanupSchedule): one runs a minute after each start',
    ].join('\n')

export const describeJobs = (j: JobsStatus) =>
    [
        j.drained ? 'Drained for a deploy: no job starts until it ends' : undefined,
        j.waiting.length ? `Waiting: ${j.waiting.join(', ')}` : undefined,
    ]
        .filter(Boolean)
        .join('\n')

export const adminPost = (maintenance: Maintenance, now: number, needsReview = false): PostItemModel => {
    const status = maintenance.status()
    return {
        name: ADMIN_POST,
        version: 1,
        title: { en: 'Server maintenance' },
        time: now,
        author: { en: 'Server' },
        tags: [
            { title: { en: status.running ? 'Running' : status.ok === false ? 'Failed' : 'Idle' } },
            ...(needsReview ? [{ title: { en: 'Needs review' }, icon: 'bell' as const }] : []),
        ],
        description: { en: describeMaintenance(status) },
    }
}

/** The catalog update's lines on the server post: the staged build (its diff and guards), and the applied catalogs. */
export const catalogLines = (
    staged: Awaited<ReturnType<CatalogAdmin['staged']>>,
    applied: Awaited<ReturnType<CatalogAdmin['applied']>>,
) => [
    ...(staged
        ? [
              `Staged ${staged.runId} (built ${staged.builtAt}), waiting for review:`,
              ...describeCatalogDiff(staged.diff),
              ...staged.guards.map((g) => `${g.failed ? 'FAILED' : 'passed'} ${g.name}: ${g.detail}`),
          ]
        : ['Nothing staged.']),
    ...(applied.length
        ? ['', 'Applied catalogs (latest first):', ...applied.map((a) => `${a.runId}, ${a.songs} songs, applied ${a.appliedAt}`)]
        : []),
]
