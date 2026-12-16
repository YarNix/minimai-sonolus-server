// Players' ratings from the catalog served: the profile works one out to show it, and the stored ratings (the
// ranking's) are recomputed after anything that changes a player's best scores or which levels count, one run at a
// time, in the background.
import type { Entry } from '../catalog/search.js'
import type { Database } from '../db/database.js'
import { setRatings } from '../db/players.js'
import { type RatingInput, playerRating } from '../scoring/rating.js'

type Best = { levelName: string; achievementUnits: number; topGrade: string }

/** The bests the rating counts: served levels with an internal level, utage aside, each new or not by its version. */
export const ratingInputs = (bests: readonly Best[], levels: ReadonlyMap<string, Entry>, newVersions: ReadonlySet<string>): RatingInput[] =>
    bests.flatMap((b) => {
        const entry = levels.get(b.levelName)
        if (!entry || entry.song.type === 'utage' || entry.chart.internalLevelValue === undefined) return []
        return [
            {
                levelName: b.levelName,
                internalLevel: entry.chart.internalLevelValue,
                achievementUnits: b.achievementUnits,
                topGrade: b.topGrade,
                isNew: newVersions.has(entry.song.version ?? ''),
            },
        ]
    })

export type RatingsDeps = {
    db: Database
    levels: () => ReadonlyMap<string, Entry>
    newVersions: () => ReadonlySet<string>
    onError?: (error: unknown) => void
}

export const createRatings = (deps: RatingsDeps) => {
    /** Waiting to run: every player, or these ones. */
    let pending: { all: boolean; ids: Set<string> } | undefined
    let running: Promise<void> | undefined

    const run = async (all: boolean, ids: string[]) => {
        const rows = await deps.db.query<{ player_id: string; level_name: string; achievement_units: number; top_grade: string }>(
            `select s.player_id, b.level_name, s.achievement_units, s.top_grade from best_scores s
               join leaderboards b on b.id = s.leaderboard_id and not b.archived
              ${all ? '' : 'where s.player_id = any($1::text[])'}`,
            all ? [] : [ids],
        )
        const byPlayer = new Map<string, Best[]>()
        for (const r of rows) {
            const list = byPlayer.get(r.player_id) ?? []
            list.push({ levelName: r.level_name, achievementUnits: r.achievement_units, topGrade: r.top_grade })
            byPlayer.set(r.player_id, list)
        }
        const [levels, newVersions] = [deps.levels(), deps.newVersions()]
        // Everyone rated now, or asked for, is written; only the ratings that changed are.
        const players = all ? (await deps.db.query<{ id: string }>('select id from players where rating > 0')).map((p) => p.id) : ids
        const who = new Set([...players, ...byPlayer.keys()])
        await setRatings(
            deps.db,
            [...who].map((id) => ({
                playerId: id,
                rating: playerRating(ratingInputs(byPlayer.get(id) ?? [], levels, newVersions)).rating,
            })),
        )
    }

    const loop = async () => {
        while (pending) {
            const { all, ids } = pending
            pending = undefined
            await run(all, [...ids]).catch((error: unknown) => (deps.onError ?? ((e) => console.error('ratings:', e)))(error))
        }
        running = undefined
    }

    return {
        /** Recomputes these players' stored ratings, or every player's without, after what runs now. */
        recompute: (playerIds?: readonly string[]) => {
            pending = {
                all: (pending?.all ?? false) || playerIds === undefined,
                ids: new Set([...(pending?.ids ?? []), ...(playerIds ?? [])]),
            }
            running ??= loop()
        },
        /** Stores one player's rating, worked out elsewhere (a profile correcting it). */
        store: (playerId: string, rating: number) =>
            setRatings(deps.db, [{ playerId, rating }]).catch((error: unknown) => (deps.onError ?? console.error)(error)),
        /** Resolves once nothing is waiting or running (for tests). */
        idle: async () => {
            // `loop()` sets `running` back to undefined when it finishes, which lint can't see.
            // oxlint-disable-next-line no-unmodified-loop-condition
            while (running) await running
        },
    }
}

export type Ratings = ReturnType<typeof createRatings>
