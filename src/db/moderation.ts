// What moderators do to plays: delete and restore replays (a deleted replay is kept, hidden, until the cleanup purges
// it), and remove a record whose replay is already gone.
import { GRADES } from 'sonolus-minimai-engine'

import type { Database, Queryable } from './database.js'
import { bannedSql } from './players.js'
import { dropBestFrom, gradeRank } from './results.js'

export type Moderated = { playerId: string; leaderboardId: number }

/**
 * Marks a replay deleted. When it is the player's best on its board, the best is set again from their other live
 * accepted replays (or removed), and the row it replaces is kept on the replay for restore. When it only set the best
 * grade or DX score, those are worked out again from the best's own play and the other live replays.
 */
const deleteIn = async (tx: Queryable, d: { id: number; by: string; reason?: string; at?: Date }): Promise<Moderated | undefined> => {
    const rows = await tx.query<{
        player_id: string
        leaderboard_id: string | number
        accepted: boolean
        grade: string | null
        dx_score: number | null
    }>(
        `update replays set deleted_at = $2, deleted_by = $3, delete_reason = $4 where id = $1 and deleted_at is null
         returning player_id, leaderboard_id, accepted, grade, dx_score`,
        [d.id, (d.at ?? new Date()).toISOString(), d.by, d.reason ?? null],
    )
    const r = rows[0]
    if (!r) return undefined
    const moderated = { playerId: r.player_id, leaderboardId: Number(r.leaderboard_id) }
    const params = [moderated.playerId, moderated.leaderboardId]
    const best = (
        await tx.query<{ replay_id: string | number | null; grade: string; dx_score: number; top_grade: string; top_dx_score: number }>(
            'select replay_id, grade, dx_score, top_grade, top_dx_score from best_scores where player_id = $1 and leaderboard_id = $2',
            params,
        )
    )[0]
    if (!best || !r.accepted) return moderated
    if (best.replay_id !== null && Number(best.replay_id) === d.id) {
        await tx.query(
            `update replays set deleted_best = (select to_jsonb(s) from best_scores s where s.player_id = $2 and s.leaderboard_id = $3) where id = $1`,
            [d.id, ...params],
        )
        await dropBestFrom(tx, d.id, moderated.playerId, moderated.leaderboardId)
        return moderated
    }
    const setGrade = r.grade === best.top_grade && best.grade !== best.top_grade
    const setDx = r.dx_score === best.top_dx_score && best.dx_score !== best.top_dx_score
    if (!setGrade && !setDx) return moderated
    const others = await tx.query<{ grade: string; dx_score: number }>(
        'select grade, dx_score from replays where player_id = $1 and leaderboard_id = $2 and accepted and deleted_at is null',
        params,
    )
    const grades = [best.grade, ...others.map((o) => o.grade)]
    const topGrade = setGrade ? grades.reduce((a, g) => (gradeRank(g) < gradeRank(a) ? g : a)) : best.top_grade
    const topDx = setDx ? Math.max(best.dx_score, ...others.map((o) => o.dx_score)) : best.top_dx_score
    await tx.query('update best_scores set top_grade = $3, top_dx_score = $4 where player_id = $1 and leaderboard_id = $2', [
        ...params,
        topGrade,
        topDx,
    ])
    return moderated
}

/** Deletes a replay (see `deleteIn`); undefined when there is no such replay or it is deleted already. */
export const deleteReplay = (db: Database, d: { id: number; by: string; reason?: string; at?: Date }) =>
    db.transaction((tx) => deleteIn(tx, d))

/** Deletes every live replay of a player, as a ban with Delete Replay does. Returns how many. */
export const deletePlayerReplays = (db: Database, d: { playerId: string; by: string; reason?: string; at?: Date }) =>
    db.transaction(async (tx) => {
        const ids = await tx.query<{ id: string | number }>(
            'select id from replays where player_id = $1 and deleted_at is null order by id',
            [d.playerId],
        )
        for (const { id } of ids) await deleteIn(tx, { id: Number(id), by: d.by, reason: d.reason, at: d.at })
        return ids.length
    })

/** What a restored replay puts back: the best it was when deleted, or else its own play. */
const CANDIDATE = `select r.player_id, r.leaderboard_id, c.*
   from replays r,
        jsonb_to_record(coalesce(r.deleted_best, jsonb_build_object(
            'achievement_units', r.achievement_units, 'dx_score', r.dx_score, 'max_combo', r.max_combo, 'grade', r.grade,
            'updated_at', r.created_at, 'top_grade', r.grade, 'top_dx_score', r.dx_score
        ))) as c(achievement_units int, dx_score int, max_combo int, grade text, updated_at timestamptz, top_grade text, top_dx_score int)
  where r.id = $1 and r.accepted`

/**
 * Restores a deleted replay: it is the best again if it beats the best there now (as it was when deleted, its date
 * too), and raises the best grade and DX score. Undefined when it isn't deleted (or was purged).
 */
const restoreIn = async (tx: Queryable, id: number): Promise<Moderated | undefined> => {
    const rows = await tx.query<{ player_id: string; leaderboard_id: string | number }>(
        'select player_id, leaderboard_id from replays where id = $1 and deleted_at is not null',
        [id],
    )
    const r = rows[0]
    if (!r) return undefined
    await tx.query(
        `insert into best_scores (player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, replay_id, updated_at, top_grade, top_dx_score)
         select player_id, leaderboard_id, achievement_units, dx_score, max_combo, grade, $1, updated_at, top_grade, top_dx_score from (${CANDIDATE}) c
         on conflict (player_id, leaderboard_id) do update set
             achievement_units = excluded.achievement_units, dx_score = excluded.dx_score, max_combo = excluded.max_combo,
             grade = excluded.grade, replay_id = excluded.replay_id, updated_at = excluded.updated_at
         where (excluded.achievement_units, excluded.dx_score) > (best_scores.achievement_units, best_scores.dx_score)`,
        [id],
    )
    await tx.query(
        `update best_scores s set
             top_grade = case when array_position($2::text[], c.top_grade) < array_position($2::text[], s.top_grade) then c.top_grade else s.top_grade end,
             top_dx_score = greatest(s.top_dx_score, c.top_dx_score)
         from (${CANDIDATE}) c
         where s.player_id = c.player_id and s.leaderboard_id = c.leaderboard_id`,
        [id, GRADES],
    )
    await tx.query('update replays set deleted_at = null, deleted_by = null, delete_reason = null, deleted_best = null where id = $1', [id])
    return { playerId: r.player_id, leaderboardId: Number(r.leaderboard_id) }
}

export const restoreReplay = (db: Database, id: number) => db.transaction((tx) => restoreIn(tx, id))

/**
 * Restores the replays a ban deleted (Delete Replay): those its moderator deleted at the moment of the ban, oldest
 * first. A replay deleted on its own, before or after, stays deleted. Returns how many.
 */
export const restorePlayerReplays = (db: Database, r: { playerId: string; by: string; deletedAt: Date }) =>
    db.transaction(async (tx) => {
        const ids = await tx.query<{ id: string | number }>(
            'select id from replays where player_id = $1 and deleted_by = $2 and deleted_at = $3 order by id',
            [r.playerId, r.by, r.deletedAt.toISOString()],
        )
        for (const { id } of ids) await restoreIn(tx, Number(id))
        return ids.length
    })

/** The player's records on open boards whose replay is gone (to retention): what Remove Record offers. */
export const recordsWithoutReplay = async (db: Queryable, playerId: string) =>
    (
        await db.query<{ leaderboard_id: string | number; level_name: string }>(
            `select s.leaderboard_id, b.level_name from best_scores s join leaderboards b on b.id = s.leaderboard_id and not b.archived
              where s.player_id = $1 and s.replay_id is null order by b.level_name`,
            [playerId],
        )
    ).map((r) => ({ boardId: Number(r.leaderboard_id), levelName: r.level_name }))

/** A record as it was when it was removed: its score, its level, and its place on the board then (none for a banned player, whom the board leaves out). */
export type RemovedRecord = {
    levelName: string
    achievementUnits: number
    dxScore: number
    maxCombo: number
    grade: string
    place?: { rank: number; of: number }
}

/**
 * Removes a player's record on a board when it has no replay (one with a replay goes by deleting the replay), and
 * returns what it was; undefined when there was none to remove. No restore.
 */
export const removeRecord = (db: Database, playerId: string, boardId: number): Promise<RemovedRecord | undefined> =>
    db.transaction(async (tx) => {
        // Its place as the board shows it: among players who aren't banned.
        const [r] = await tx.query<{
            level_name: string
            achievement_units: number
            dx_score: number
            max_combo: number
            grade: string
            banned: boolean
            rank: string | number
            of: string | number
        }>(
            `select b.level_name, s.achievement_units, s.dx_score, s.max_combo, s.grade, ${bannedSql('me')} as banned,
                    1 + (select count(*) from best_scores o join players op on op.id = o.player_id
                          where o.leaderboard_id = s.leaderboard_id and not ${bannedSql('op')}
                            and (o.achievement_units > s.achievement_units
                                 or (o.achievement_units = s.achievement_units and o.dx_score > s.dx_score))) as rank,
                    (select count(*) from best_scores o join players op on op.id = o.player_id
                      where o.leaderboard_id = s.leaderboard_id and not ${bannedSql('op')}) as of
               from best_scores s join leaderboards b on b.id = s.leaderboard_id join players me on me.id = s.player_id
              where s.player_id = $1 and s.leaderboard_id = $2 and s.replay_id is null
                for update of s`,
            [playerId, boardId],
        )
        if (!r) return undefined
        // Still without a replay: a play that just landed may have given it one, and that goes by deleting the replay.
        const deleted = await tx.query(
            'delete from best_scores where player_id = $1 and leaderboard_id = $2 and replay_id is null returning 1',
            [playerId, boardId],
        )
        if (deleted.length === 0) return undefined
        return {
            levelName: r.level_name,
            achievementUnits: r.achievement_units,
            dxScore: r.dx_score,
            maxCombo: r.max_combo,
            grade: r.grade,
            ...(r.banned ? {} : { place: { rank: Number(r.rank), of: Number(r.of) } }),
        }
    })
