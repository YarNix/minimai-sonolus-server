// The daily report in the activity log: plays, new players, error responses and file build failures over the day.
// Responses and build failures are counted in memory (not a row per request); a quiet day still gets its row, so a
// missing one means the server was down.
import type { Queryable } from '../db/database.js'
import type { Activity } from './activity.js'

export const createCounters = () => {
    let counts = { responses5xx: 0, responses4xx: 0, buildFailures: 0 }
    return {
        /** An answered request's status (only 4xx and 5xx count). */
        response: (status: number) => {
            if (status >= 500) counts.responses5xx++
            else if (status >= 400) counts.responses4xx++
        },
        buildFailed: () => void counts.buildFailures++,
        /** The counts so far, starting again from zero. */
        take: () => {
            const taken = counts
            counts = { responses5xx: 0, responses4xx: 0, buildFailures: 0 }
            return taken
        },
    }
}

export type Counters = ReturnType<typeof createCounters>

/** Writes the report of what happened since `since`, and starts the counters again. */
export const writeDailyReport = async (deps: { db: Queryable; activity: Activity; counters: Counters; since: Date }) => {
    const at = deps.since.toISOString()
    const [plays] = await deps.db.query<{ accepted: string | number; rejected: string | number }>(
        'select count(*) filter (where accepted) as accepted, count(*) filter (where not accepted) as rejected from replays where created_at >= $1',
        [at],
    )
    const [players] = await deps.db.query<{ n: string | number }>('select count(*) as n from players where first_seen >= $1', [at])
    const detail = {
        accepted: Number(plays!.accepted),
        rejected: Number(plays!.rejected),
        newPlayers: Number(players!.n),
        ...deps.counters.take(),
    }
    const total = detail.accepted + detail.rejected
    await deps.activity.write({
        actor: 'server',
        kind: 'report.daily',
        title: `Daily report: ${total} plays, ${detail.newPlayers} new players, ${detail.responses5xx} server errors`,
        detail,
        ok: detail.responses5xx === 0 && detail.buildFailures === 0,
    })
}

const DAY = 24 * 60 * 60_000

/** Writes the report at each midnight UTC. Returns a stop function. */
export const scheduleDailyReport = (deps: {
    db: Queryable
    activity: Activity
    counters: Counters
    onError?: (error: unknown) => void
}) => {
    let since = new Date()
    let timer: NodeJS.Timeout
    const arm = () => {
        const next = Math.ceil((Date.now() + 1) / DAY) * DAY
        timer = setTimeout(() => {
            const until = new Date()
            writeDailyReport({ ...deps, since }).catch((error: unknown) => deps.onError?.(error))
            since = until
            arm()
        }, next - Date.now())
        timer.unref()
    }
    arm()
    return () => clearTimeout(timer)
}
