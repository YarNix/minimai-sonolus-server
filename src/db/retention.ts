// Replay retention: each player keeps their newest replays up to a cap, a replay
// expires some days after it was made, and a record's replay is exempt from both while the record is within the
// top N of its board. Records pushed out of the top N keep their score and lose their replay (replay_id set null).
import type { Database, Queryable } from './database.js'
import { bannedSql } from './players.js'

export type Retention = {
    /** Unprotected replays a player keeps, newest first. */
    cap: number
    /** Days after which an unprotected replay is deleted. */
    maxAgeDays: number
    /** A record's replay is protected while the record ranks within this many on its board. */
    protectTop: number
}

export const RETENTION: Retention = { cap: 25, maxAgeDays: 30, protectTop: 50 }

/**
 * The replays past the cap or the age, protected ones left out. A record is protected by its rank on its board
 * (`RANK_ORDER`, shared in a tie, so a tie at the edge is protected whole); a protected replay does not count toward
 * its player's cap. Banned players' records take no place in the ranking, as on the board, but each keeps the
 * protection of the place it would have (1 + the records of players not banned above it), so an unban loses nothing.
 */
export const replaysToEvict = async (db: Queryable, r: Retention, playerId?: string): Promise<number[]> => {
    const rows = await db.query<{ id: string | number }>(
        `with scored as (
             select s.leaderboard_id, s.replay_id, s.achievement_units, s.dx_score, ${bannedSql('p')} as banned
               from best_scores s join players p on p.id = s.player_id
         ),
         ranked as (
             -- rank() over RANK_ORDER among the players not banned, worked out for every record.
             select x.replay_id,
                    1 + (select count(*) from scored o
                          where o.leaderboard_id = x.leaderboard_id and not o.banned
                            and (o.achievement_units, o.dx_score) > (x.achievement_units, x.dx_score)) as rank
               from scored x
         ),
         protected as (select replay_id as id from ranked where replay_id is not null and rank <= $1),
         unprotected as (
             select id, created_at,
                    row_number() over (partition by player_id order by created_at desc, id desc) as newest
               from replays
              where id not in (select id from protected) and deleted_at is null and ($4::text is null or player_id = $4)
         )
         select id from unprotected
          where newest > $2 or created_at < now() - $3 * interval '1 day'
          order by id`,
        [r.protectTop, r.cap, r.maxAgeDays, playerId ?? null],
    )
    return rows.map((row) => Number(row.id))
}

/** Deletes the replays deleted more than `days` ago (until then they can be restored). Returns how many. */
export const purgeDeletedReplays = async (db: Queryable, days: number) =>
    Number(
        (
            await db.query<{ n: string | number }>(
                `with gone as (delete from replays where deleted_at < now() - $1 * interval '1 day' returning 1) select count(*) as n from gone`,
                [days],
            )
        )[0]!.n,
    )

export const deleteReplays = async (db: Queryable, ids: number[]) => {
    if (ids.length > 0) await db.query('delete from replays where id = any($1::bigint[])', [ids])
}

/**
 * Deletes the replay files no replay refers to any more (a file two replays share stays until both are gone), and
 * runs `deleteObjects` on them in the same transaction: a failure there keeps the rows for the next run. The upload
 * that stores replay files takes the same lock, so a file it is about to reuse can't go in between.
 */
export const deleteUnusedReplayFiles = async (
    db: Database,
    deleteObjects: (rows: { kind: string; key: string; resc_object: string | null }[]) => Promise<void>,
) =>
    db.transaction(async (tx) => {
        await tx.query(`select pg_advisory_xact_lock(${REPLAY_FILES_LOCK})`)
        const rows = await tx.query<{ kind: string; key: string; resc_object: string | null }>(
            `delete from resources f where f.kind in ('replay_data', 'replay_configuration')
               and not exists (select 1 from replays r where r.data_key = f.key or r.configuration_key = f.key)
             returning kind, key, resc_object`,
        )
        await deleteObjects(rows)
        return rows.length
    })

/**
 * Taken by whatever stores or deletes replay files: shared by uploads, whose file writes never conflict with each
 * other, and alone by cleanup. An upload's store writes stay under it: written before, a reused file whose row cleanup is deleting
 * could go between the write and the upload's row.
 */
export const REPLAY_FILES_LOCK = 727275

/** Sessions past their expiry. Returns how many. */
export const deleteExpiredSessions = async (db: Queryable) =>
    (
        await db.query<{ n: string | number }>(
            'with gone as (delete from sessions where expires_at <= now() returning 1) select count(*) as n from gone',
        )
    )[0]!.n

/** Submits never followed by their upload (a pending upload lives an hour). Returns how many. */
export const deleteStalePending = async (db: Queryable) =>
    (
        await db.query<{ n: string | number }>(
            `with gone as (delete from pending_uploads where created_at < now() - interval '1 hour' returning 1) select count(*) as n from gone`,
        )
    )[0]!.n
