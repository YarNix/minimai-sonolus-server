// Admins replacing a level's data, and its song's music, cover and preview, from the app: the Edit form on a level,
// then the files it uploads. Each field starts with the key of the file served in place of Drive's (empty when
// Drive's is served). The app leaves out a field the admin didn't touch, sends '' for one cleared, and the SHA-1 of a
// new file, which it then uploads. So a field is read from the values as sent (`rawOptions`): left out = unchanged,
// '' = serve Drive's again, a hash = the new file.
import type { ActivityEvent } from './activity.js'
import { createHash, randomUUID } from 'node:crypto'

import type { ServerFormModel } from '@sonolus/express'

import { type Song, levelLabel } from '../catalog/schema.js'
import { SCORE_RULES_VERSION } from 'sonolus-minimai-engine'
import type { Database } from '../db/database.js'
import { type BoardChanges, settleBoards } from '../db/levels.js'
import {
    type LevelOverride,
    OVERRIDE_KINDS,
    type OverrideColumn,
    type SongOverrides,
    loadOverrides,
    setLevelOverride,
    setOverrides,
} from '../db/overrides.js'
import { saveResources } from '../db/resources.js'
import { derivedBackgroundKey, derivedPreviewKey, objectName } from '../files/keys.js'
import type { Publisher } from '../files/publish.js'
import type { ResourceIndex } from '../files/route.js'
import { type LevelFacts, UploadError, type UploadField, type UploadTools, processUpload } from '../files/uploads.js'
import type { ObjectStore } from '../storage/objectStore.js'
import type { SessionUser } from './sessions.js'

/** The largest file an admin may upload; the server's upload limit is set to it. */
export const ADMIN_UPLOAD_BYTES = 32 * 1024 * 1024

export const EDIT_FIELDS: readonly UploadField[] = ['cover', 'bgm', 'preview', 'data']

const KINDS = { ...OVERRIDE_KINDS, data: 'level_data' } as const
const VALIDATION = { data: 'levelData', bgm: 'levelBgm', cover: 'levelCover', preview: 'levelPreview' } as const
const NAMES = {
    data: { en: 'Level data', ja: '譜面データ' },
    bgm: { en: 'Music', ja: '楽曲' },
    cover: { en: 'Cover', ja: 'ジャケット' },
    preview: { en: 'Preview', ja: 'プレビュー' },
}

/** What the form starts with: the files served in place of Drive's, the level's data and the song's others. */
export type EditCurrent = SongOverrides & { data?: string }

/** The Edit form, each field filled with the file served in place of Drive's. */
export const editForm = (current: EditCurrent = {}) =>
    ({
        title: '#EDIT',
        icon: 'edit',
        description: {
            en: "Level data replaces this difficulty's chart; when its notes change, the leaderboard starts a new board and the old one is archived with its scores. Music, cover and preview are replaced for every difficulty of the song. Clear a field to serve Drive's file again. A new music file also gets a preview cut from it, unless the song has an uploaded preview; a new cover also makes the background.",
            ja: '譜面データはこの難易度の譜面を差し替えます。ノーツが変わるとランキングは新しくなり、以前のものはスコアごと保管されます。楽曲・ジャケット・プレビューはこの曲の全難易度で差し替えます。欄を空にすると Drive のファイルに戻ります。新しい楽曲からはプレビューも切り出します（アップロードしたプレビューがある場合を除く）。新しいジャケットからは背景も作ります。',
        },
        requireConfirmation: false,
        options: Object.fromEntries(
            EDIT_FIELDS.map((f) => [
                f,
                {
                    name: NAMES[f],
                    required: false,
                    type: 'file' as const,
                    def: current[f] ?? '',
                    validation: { type: VALIDATION[f], maxSize: ADMIN_UPLOAD_BYTES },
                },
            ]),
        ),
    }) satisfies ServerFormModel

/** The level an edit is made on: its name, and the notes hash of Drive's data (null when Drive's doesn't build). */
export type EditLevel = { name: string; driveNotesHash: string | null }

/** A level as players name it, for the log; its name when the song no longer has it. */
const labelOf = (song: Song, level: EditLevel) => {
    const chart = song.charts.find((c) => c.name === level.name)
    return chart ? levelLabel(song, chart) : level.name
}

type Changes = Partial<Record<OverrideColumn | 'data', string | null>>
type Pending = { song: Song; level: EditLevel; admin: SessionUser; changes: Changes; uploads: UploadField[]; at: number }
type Built = {
    kind: string
    key: string
    body: Buffer
    contentType: string
    original?: Buffer
    source: 'upload' | 'derived'
    facts?: LevelFacts
}

/** How long a submitted edit waits for its files. */
const PENDING_MS = 60 * 60 * 1000

const sha1 = (body: Buffer) => createHash('sha1').update(body).digest('hex')

export type EditDeps = {
    db: Database
    store: ObjectStore
    tools: UploadTools
    resources: ResourceIndex
    /** Every song's overrides, served by items; kept up to date here. */
    overrides: Map<string, SongOverrides>
    /** Every level's data override, served by items and checked against by results; kept up to date here. */
    levelOverrides: Map<string, LevelOverride>
    /** Called after a level's data changed: what is visible (and what is staff-only) has to be worked out again. */
    levelsChanged?: () => void
    /** The scoring rules boards are settled under; the engine's by default. */
    rules?: string
    publisher?: Publisher
    log: (line: string) => void
    /** Writes each edit, and each refused, to the activity log. */
    record?: (e: ActivityEvent) => void
    now?: () => number
}

export const createEdits = (deps: EditDeps) => {
    const pending = new Map<string, Pending>()
    const now = deps.now ?? Date.now
    const rules = deps.rules ?? SCORE_RULES_VERSION
    const who = (admin: SessionUser) => `${admin.name}#${admin.handle}`
    const currentOf = (song: Song, level: EditLevel): EditCurrent => ({
        ...deps.overrides.get(song.songKey),
        ...(deps.levelOverrides.has(level.name) ? { data: deps.levelOverrides.get(level.name)!.dataKey } : {}),
    })

    /** Stores the built files, records them and the overrides, settles the level's board, and serves them from the next request on. */
    const apply = async (song: Song, level: EditLevel, admin: SessionUser, changes: Changes, built: Built[]) => {
        const current = currentOf(song, level)
        // A new music file gets a preview cut from it, and reverting it takes that preview with it; an uploaded
        // preview stays either way.
        if (changes.bgm !== undefined && changes.preview === undefined && !(current.preview && !current.previewDerived)) {
            if (changes.bgm === null) {
                if (current.previewDerived) changes.preview = null
            } else if (song.demoSeek !== undefined && deps.tools.audio) {
                const bgm = built.find((b) => b.kind === 'level_bgm')!
                const key = derivedPreviewKey(changes.bgm, song.demoSeek, song.demoLen)
                const body = await deps.tools.audio.preview(bgm.body, 'mp3', song.demoSeek, song.demoLen)
                built.push({ kind: 'level_preview', key, body, contentType: 'audio/mpeg', source: 'derived' })
                changes.preview = key
            }
        }
        // A new cover makes the background too; reverting the cover serves Drive's background again.
        if (changes.cover === null && current.background) changes.background = null
        else if (changes.cover && deps.tools.background) {
            const cover = built.find((b) => b.kind === 'level_cover')!
            const body = await deps.tools.background(cover.original!)
            built.push({
                kind: 'background_image',
                key: derivedBackgroundKey(changes.cover),
                body,
                contentType: 'image/png',
                source: 'derived',
            })
            changes.background = derivedBackgroundKey(changes.cover)
        }
        const { data, ...songChanges } = changes
        // The notes the level serves after this edit: the new data's, or Drive's when reverted.
        const facts = data ? built.find((b) => b.kind === 'level_data')!.facts! : undefined
        for (const b of built) {
            if (b.original) await deps.store.put(`uploads/${b.key}`, b.original)
            await deps.store.put(objectName(b.kind, b.key), b.body, { contentType: b.contentType })
        }
        const boardChanges = await deps.db.transaction(async (tx): Promise<BoardChanges | undefined> => {
            for (const source of ['upload', 'derived'] as const) {
                const rows = built
                    .filter((b) => b.source === source)
                    .map((b) => ({ kind: b.kind as never, key: b.key, size: b.body.length, sha1: sha1(b.body) }))
                await saveResources(tx, rows, source, admin.id)
            }
            if (!(await setOverrides(tx, song.songKey, songChanges))) throw new UploadError(`${song.songKey} has no row`)
            if (data === undefined) return undefined
            if (!(await setLevelOverride(tx, level.name, data))) throw new UploadError(`${level.name} has no row`)
            return settleBoards(tx, [{ name: level.name, notes_hash: facts?.notesHash ?? level.driveNotesHash }], rules, {
                overridden: true,
            })
        })
        for (const b of built) deps.resources.record(b.kind as never, b.key, b.body)
        const next = await loadOverrides(deps.db)
        deps.overrides.clear()
        for (const [k, v] of next) deps.overrides.set(k, v)
        if (data !== undefined) {
            if (data && facts) deps.levelOverrides.set(level.name, { dataKey: data, ...facts })
            else deps.levelOverrides.delete(level.name)
            deps.levelsChanged?.()
        }
        for (const b of built) void deps.publisher?.publish(b.kind, b.key)
        const said = (Object.keys(changes) as (keyof Changes)[]).map(
            (f) => `${f} ${current[f]?.slice(0, 8) ?? 'Drive'} → ${changes[f]?.slice(0, 8) ?? 'Drive'}`,
        )
        const boards = boardChanges && [
            ...(boardChanges.archived.length > 0 ? ['board archived'] : []),
            ...(boardChanges.reopened.length > 0 ? ['earlier board reopened'] : []),
        ]
        const where = data === undefined ? song.songKey : `${level.name} (${song.songKey})`
        const line = `${who(admin)} edited ${where}: ${said.join(', ')}${boards?.length ? `; ${boards.join(', ')}` : ''}`
        deps.log(line)
        deps.record?.({
            actor: admin,
            kind: data === undefined ? 'song.edit' : 'level.data',
            target: data === undefined ? song.songKey : level.name,
            title: line,
            ok: true,
            detail: {
                songTitle: song.title,
                levelLabel: labelOf(song, level),
                changed: Object.keys(changes),
                boards: [...(boardChanges?.archived.length ? ['archived'] : []), ...(boardChanges?.reopened.length ? ['reopened'] : [])],
            },
        })
    }

    /** The submitted form: what changes, and the files to upload (their hashes). */
    const submit = async (song: Song, level: EditLevel, admin: SessionUser, sent: Record<string, unknown>) => {
        const current = currentOf(song, level)
        const changes: Changes = {}
        const uploads: UploadField[] = []
        for (const f of EDIT_FIELDS) {
            const value = sent[f]
            if (value === undefined || value === (current[f] ?? '')) continue
            if (value === '') changes[f] = null
            else if (typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)) {
                changes[f] = value
                uploads.push(f)
            } else return 400 as const
        }
        for (const [key, p] of pending) if (now() - p.at > PENDING_MS) pending.delete(key)
        if (uploads.length === 0) {
            try {
                if (Object.keys(changes).length > 0) await apply(song, level, admin, changes, [])
            } catch (error) {
                if (!(error instanceof UploadError)) throw error
                const line = `${who(admin)} edit of ${level.name} refused: ${error.message}`
                deps.log(line)
                deps.record?.({
                    actor: admin,
                    kind: 'song.edit',
                    target: level.name,
                    title: line,
                    ok: false,
                    detail: { levelLabel: labelOf(song, level), error: error.message },
                })
                return 400 as const
            }
            return { key: '', hashes: [], shouldUpdateItem: true }
        }
        const key = randomUUID()
        pending.set(key, { song, level, admin, changes, uploads, at: now() })
        return { key, hashes: uploads.map((f) => changes[f]!) }
    }

    /** Whether an upload key is one this admin was given. */
    const preUpload = (key: string, admin: SessionUser) => pending.get(key)?.admin.id === admin.id

    /** The files of a submitted edit: each must be the one promised, and readable. */
    const upload = async (key: string, admin: SessionUser, files: { originalname: string; buffer: Buffer }[]) => {
        const p = pending.get(key)
        if (p?.admin.id !== admin.id) return 400 as const
        pending.delete(key)
        const built: Built[] = []
        try {
            for (const f of p.uploads) {
                const hash = p.changes[f]!
                const file = files.find((x) => x.originalname === hash && sha1(x.buffer) === hash)
                if (!file) throw new UploadError(`${f}: the file is not the one submitted`)
                built.push({
                    kind: KINDS[f],
                    key: hash,
                    original: file.buffer,
                    source: 'upload',
                    ...(await processUpload(f, file.buffer, deps.tools)),
                })
            }
            await apply(p.song, p.level, admin, p.changes, built)
        } catch (error) {
            if (!(error instanceof UploadError)) throw error
            const line = `${who(admin)} edit of ${p.level.name} refused: ${error.message}`
            deps.log(line)
            deps.record?.({
                actor: admin,
                kind: 'song.edit',
                target: p.level.name,
                title: line,
                ok: false,
                detail: { levelLabel: labelOf(p.song, p.level), error: error.message },
            })
            return 400 as const
        }
        return { shouldUpdateItem: true }
    }

    return { submit, preUpload, upload }
}
