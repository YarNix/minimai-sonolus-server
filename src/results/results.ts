// Level results: the app submits a replay item, then uploads its two files. The upload is validated against the
// level data the player was served (src/scoring); the play goes on the level's board for those notes, created by
// the first play uploaded to it, and an accepted one raises the player's best there.
//
// RESULT_VALIDATION=log (the default while real plays are being checked) keeps every replay and only logs a
// failed check; `enforce` answers 400 and stores nothing. A play on notes the level no longer serves is refused
// either way: it has no board to go on.
import { createHash, randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'

import type { ReplayConfiguration, ReplayData, ReplayItem } from '@sonolus/core'

import type { SessionStore, SessionUser } from '../admin/sessions.js'
import type { NoteCounts } from '../catalog/schema.js'
import { countNotes, type LevelEntities, notesHash, SCORE_RULES_VERSION } from 'sonolus-minimai-engine'
import type { Database } from '../db/database.js'
import { dataKeysBySha1, resourceObject, saveResources } from '../db/resources.js'
import {
    type Verdict,
    addPending,
    boardForPlay,
    deletePending,
    dropBestFrom,
    findPending,
    insertReplay,
    raiseBest,
    saveReplayFiles,
    storedReplays,
    updateReplayVerdict,
} from '../db/results.js'
import { REPLAY_FILES_LOCK, type Retention } from '../db/retention.js'
import { readAll } from '../files/sources.js'
import { ReplayError, readReplay } from '../scoring/replay.js'
import { validatePlay } from '../scoring/validate.js'
import type { ObjectStore } from '../storage/objectStore.js'
import { evictReplays } from './retention.js'

export type ResultMode = 'log' | 'enforce'

/** A level as served now: its data key and the notes hash of that data. */
export type ServedLevel = { dataKey: string; notesHash: string }

export type ResultDeps = {
    db: Database
    store: ObjectStore
    /** The bucket replay files are copied to: read from there once the local copy is gone, and deleted there too. */
    bucket?: ObjectStore
    /** Copies a stored file to the bucket; an uploaded replay's files are copied at once. */
    publish?: (kind: string, key: string) => Promise<boolean>
    sessions: SessionStore
    /** The level data under a key (stored, else built), or undefined when it cannot be had. */
    levelData: (dataKey: string) => Promise<Buffer | undefined>
    /** The level as served now, or undefined for a level not served. */
    servedLevel: (levelName: string) => ServedLevel | undefined
    /** The scoring rules boards are made under; the engine's by default. */
    rules?: string
    mode: ResultMode
    /** Each upload then evicts the player's replays past the cap or the age; without it, none are deleted. */
    retention?: Retention
    log?: (line: string) => void
    /** Called after a player's best on a board changed: a play raised it, or a re-check rejected the replay it came from. */
    onBestRaised?: (boardId: number, playerId: string) => void
    newKey?: () => string
}

/** The largest replay file an upload takes; a 795-note chart's replay is about 40 KB. */
export const MAX_REPLAY_FILE_BYTES = 5 * 1024 * 1024

/** The object a replay file is stored under, which is also where it is served (`/files/<object>`). */
export const replayObject = (kind: 'replay_data' | 'replay_configuration', key: string) => resourceObject(kind, key)

const sha1 = (body: Buffer) => createHash('sha1').update(body).digest('hex')
const parse = (body: Buffer): unknown => JSON.parse((body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString('utf8'))
const percent = (units: number) => `${(units / 10_000).toFixed(4)}%`

/** Level data as a play needs it: the entities to check against, its notes and counts, and its hash. */
type Played = { key: string; entities: LevelEntities['entities']; notesHash: string; notes: NoteCounts; size: number; sha1: string }

export const createResults = (deps: ResultDeps) => {
    const { db, store, mode } = deps
    const rules = deps.rules ?? SCORE_RULES_VERSION
    const log = deps.log ?? ((line: string) => console.log(`result: ${line}`))
    const who = (user: SessionUser) => `${user.name}#${user.handle}`

    const played = async (key: string): Promise<Played | undefined> => {
        const body = await deps.levelData(key)
        if (!body) return undefined
        const level = parse(body) as LevelEntities
        return { key, entities: level.entities, notesHash: notesHash(level), notes: countNotes(level.entities), size: body.length, sha1: sha1(body) }
    }

    /**
     * The level data a submit names by hash. Any key with that hash will do (two keys can build the same bytes):
     * the notes are checked against the level after. A hash not recorded yet may still be the current data's.
     */
    const dataKeyOf = async (hash: string, level: ServedLevel) => {
        const keys = await dataKeysBySha1(db, hash)
        if (keys.includes(level.dataKey)) return level.dataKey
        if (keys[0]) return keys[0]
        return (await played(level.dataKey))?.sha1 === hash ? level.dataKey : undefined
    }

    /** The level, its data and the play's file hashes, checked; the pending upload waits for the files. */
    const submit = async ({ session, replay }: { session: string | undefined; replay: ReplayItem }) => {
        const user = await deps.sessions.user(session)
        if (!user) return 401
        const refuse = (why: string) => (log(`${who(user)}: submit refused, ${why}`), 400 as const)
        const level = deps.servedLevel(replay.level.name)
        if (!level) return refuse(`level ${replay.level.name} is not one we serve`)
        const dataHash = replay.data.hash
        const configurationHash = replay.configuration.hash
        if (!dataHash || !configurationHash) return refuse('files without hashes')
        // The app keeps only hashes in the level it submits. Level data served without one (cached by the phone
        // before) comes without: the level's data now is assumed, and checked at upload.
        const levelHash = replay.level.data.hash
        const levelDataKey = levelHash ? await dataKeyOf(levelHash, level) : level.dataKey
        if (!levelDataKey) return refuse(`${replay.level.name}: level data ${levelHash} is not ours`)
        const data = await played(levelDataKey)
        if (!data) return refuse(`${replay.level.name}: no level data for ${levelDataKey}`)
        if (data.notesHash !== level.notesHash) return refuse(`${replay.level.name}: played on notes the level no longer serves (board-not-current)`)
        await saveResources(db, [{ kind: 'level_data', key: levelDataKey, size: data.size, sha1: data.sha1 }])
        const key = (deps.newKey ?? randomUUID)()
        await addPending(db, { key, playerId: user.id, levelName: replay.level.name, levelDataKey, dataHash, configurationHash })
        return { key, hashes: [dataHash, configurationHash] }
    }

    const preUpload = async ({ session, key }: { session: string | undefined; key: string }) => {
        const user = await deps.sessions.user(session)
        if (!user) return 401
        const pending = await findPending(db, key)
        return pending?.playerId === user.id ? true : 400
    }

    const check = (entities: Played['entities'], data: Buffer, configuration: Buffer): Verdict => {
        try {
            const v = validatePlay(entities, readReplay(parse(data) as ReplayData, parse(configuration) as ReplayConfiguration))
            if (!v.ok) return { accepted: false, reason: v.reason, detail: v.detail }
            // The stored judgments are the table a replay shows: by kind of note.
            const { achievementUnits, dxScore, maxCombo, grade, byKind, endedByChallenge } = v
            return { accepted: true, score: { achievementUnits, dxScore, maxCombo, grade, judgments: byKind, endedByChallenge } }
        } catch (error) {
            if (error instanceof ReplayError || error instanceof SyntaxError || (error instanceof Error && 'code' in error))
                return { accepted: false, reason: 'unreadable', detail: error.message }
            throw error
        }
    }

    const upload = async ({ session, key, files }: { session: string | undefined; key: string; files: { originalname: string; buffer: Buffer }[] }) => {
        const user = await deps.sessions.user(session)
        if (!user) return 401
        const pending = await findPending(db, key)
        if (pending?.playerId !== user.id) return 400
        if (files.some((f) => f.buffer.length > MAX_REPLAY_FILE_BYTES)) {
            log(`${who(user)}: upload refused, a file over ${MAX_REPLAY_FILE_BYTES} bytes`)
            return 400
        }
        const fileOf = (hash: string) => files.find((f) => f.originalname === hash && sha1(f.buffer) === hash)?.buffer
        const data = fileOf(pending.dataHash)
        const configuration = fileOf(pending.configurationHash)
        if (!data || !configuration) {
            log(`${who(user)}: upload refused, the files do not match the submitted hashes`)
            return 400
        }
        const refuse = async (why: string) => {
            await deletePending(db, key)
            log(`${who(user)} ${pending.levelName}: upload refused, ${why}`)
            return 400 as const
        }

        // The notes again: ingest may have changed what the level serves since the submit.
        const level = await played(pending.levelDataKey)
        if (!level) return refuse(`no level data for ${pending.levelDataKey}`)
        if (level.notesHash !== deps.servedLevel(pending.levelName)?.notesHash) return refuse('the level serves other notes now (board-not-current)')
        const verdict = check(level.entities, data, configuration)
        if (!verdict.accepted && mode === 'enforce') return refuse(`rejected, ${verdict.reason} (${verdict.detail})`)

        const replayFiles = [
            { kind: 'replay_data' as const, key: pending.dataHash, body: data },
            { kind: 'replay_configuration' as const, key: pending.configurationHash, body: configuration },
        ]
        const { board, raised } = await db.transaction(async (tx) => {
            // Stored under the lock the replay file cleanup takes, so a shared file can't be deleted in between.
            await tx.query(`select pg_advisory_xact_lock(${REPLAY_FILES_LOCK})`)
            for (const f of replayFiles) await store.put(replayObject(f.kind, f.key), f.body, { contentType: 'application/octet-stream' })
            await saveReplayFiles(tx, replayFiles.map((f) => ({ kind: f.kind, key: f.key, size: f.body.length, sha1: f.key })), user.id)
            const boardId = await boardForPlay(tx, pending.levelName, level.notesHash, rules, level.notes)
            const replayId = await insertReplay(tx, {
                playerId: user.id,
                leaderboardId: boardId,
                levelDataKey: pending.levelDataKey,
                dataKey: pending.dataHash,
                configurationKey: pending.configurationHash,
                ...verdict,
            })
            await deletePending(tx, key)
            if (!verdict.accepted) return { board: boardId, raised: false }
            const { achievementUnits, dxScore, maxCombo, grade } = verdict.score
            return { board: boardId, raised: await raiseBest(tx, { playerId: user.id, leaderboardId: boardId, achievementUnits, dxScore, maxCombo, grade, replayId }) }
        })
        if (raised) deps.onBestRaised?.(board, user.id)
        for (const f of replayFiles) void deps.publish?.(f.kind, f.key)
        const where = `${pending.levelName} board #${board}`
        log(
            verdict.accepted
                ? `${who(user)} ${where}: ${percent(verdict.score.achievementUnits)} DX ${verdict.score.dxScore} ${verdict.score.grade}${raised ? ', new best' : ''}`
                : `${who(user)} ${where}: would be rejected, ${verdict.reason} (${verdict.detail}); kept because RESULT_VALIDATION=log`,
        )
        // The upload has succeeded either way: a failed eviction is retried by the nightly cleanup.
        if (deps.retention)
            await evictReplays({ db, store, bucket: deps.bucket, retention: deps.retention }, user.id).then(
                (n) => n > 0 && log(`${who(user)}: ${n} older replays deleted (cap ${deps.retention!.cap})`),
                (error: unknown) => log(`${who(user)}: evicting replays failed: ${error instanceof Error ? error.message : String(error)}`),
            )
        return {}
    }

    /**
     * Checks stored replays again (the rejected ones, or `all`) against the level data each was checked against,
     * and records the new verdict. An accepted one raises its player's best on its board. A rejected one that was the
     * best on an open board gives way to the player's next accepted replay there, or the best goes when none is left.
     * A replay on an archived board is rejected as `board-not-current`, and the board keeps its records. For a fixed
     * bug, a rule added, or before switching to enforce.
     */
    const recheck = async (all = false) => {
        const lines: string[] = []
        for (const r of await storedReplays(db, all)) {
            // A replay file is read from the bucket once its local copy is gone.
            const read = async (name: string) => {
                const stored = (await store.get(name)) ?? (await deps.bucket?.get(name))
                return stored ? readAll(stored.stream) : undefined
            }
            const [level, data, configuration] = [
                await played(r.levelDataKey),
                await read(replayObject('replay_data', r.dataKey)),
                await read(replayObject('replay_configuration', r.configurationKey)),
            ]
            const where = `#${r.id} ${r.levelName} board #${r.leaderboardId}`
            if (!level || !data || !configuration) {
                lines.push(`${where}: skipped (${!level ? 'level data missing' : 'files missing'})`)
                continue
            }
            const verdict: Verdict = r.boardOpen
                ? check(level.entities, data, configuration)
                : { accepted: false, reason: 'board-not-current', detail: `board #${r.leaderboardId} of ${r.levelName} is archived` }
            const { raised, lowered } = await db.transaction(async (tx) => {
                await updateReplayVerdict(tx, r.id, verdict)
                // An archived board keeps its records as they were.
                if (!verdict.accepted) return { raised: false, lowered: r.boardOpen && (await dropBestFrom(tx, r.id, r.playerId, r.leaderboardId)) }
                const { achievementUnits, dxScore, maxCombo, grade } = verdict.score
                return { raised: await raiseBest(tx, { playerId: r.playerId, leaderboardId: r.leaderboardId, achievementUnits, dxScore, maxCombo, grade, replayId: r.id }), lowered: false }
            })
            if (raised || lowered) deps.onBestRaised?.(r.leaderboardId, r.playerId)
            lines.push(
                `${where}: ` +
                    (verdict.accepted
                        ? `${percent(verdict.score.achievementUnits)} DX ${verdict.score.dxScore} ${verdict.score.grade} max combo ${verdict.score.maxCombo}${verdict.score.endedByChallenge ? ' (Life Challenge ended it)' : ''}${raised ? ', new best' : ''}`
                        : `rejected, ${verdict.reason} (${verdict.detail})${lowered ? ', best set again from the other replays' : ''}`),
            )
        }
        return lines
    }

    return { submit, preUpload, upload, recheck }
}
