// The activity log's rows: what admins, moderators and the server did (src/admin/activity.ts writes them).
import type { Queryable } from './database.js'

export type ActorKind = 'admin' | 'server' | 'schedule' | 'script'

export type ActivityRow = {
    id: number
    at: Date
    actorKind: ActorKind
    actorId?: string
    actorName?: string
    actorHandle?: string
    kind: string
    target?: string
    title: string
    summary?: string
    detail: Record<string, unknown>
    ok?: boolean
    /** None while it runs. */
    finishedAt?: Date
}

type Row = {
    id: string | number
    at: Date | string
    actor_kind: ActorKind
    actor_id: string | null
    actor_name: string | null
    actor_handle: string | null
    kind: string
    target: string | null
    title: string
    summary: string | null
    detail: Record<string, unknown> | string
    ok: boolean | null
    finished_at: Date | string | null
}

const toRow = (r: Row): ActivityRow => ({
    id: Number(r.id),
    at: new Date(r.at),
    actorKind: r.actor_kind,
    ...(r.actor_id === null ? {} : { actorId: r.actor_id }),
    ...(r.actor_name === null ? {} : { actorName: r.actor_name }),
    ...(r.actor_handle === null ? {} : { actorHandle: r.actor_handle }),
    kind: r.kind,
    ...(r.target === null ? {} : { target: r.target }),
    title: r.title,
    ...(r.summary === null ? {} : { summary: r.summary }),
    detail: typeof r.detail === 'string' ? (JSON.parse(r.detail) as Record<string, unknown>) : r.detail,
    ...(r.ok === null ? {} : { ok: r.ok }),
    ...(r.finished_at === null ? {} : { finishedAt: new Date(r.finished_at) }),
})

const SELECT = `select a.id, a.at, a.actor_kind, a.actor_id, p.name as actor_name, p.handle as actor_handle, a.kind, a.target, a.title,
        a.summary, a.detail, a.ok, a.finished_at
   from activity a left join players p on p.id = a.actor_id`

export type NewActivity = {
    actorKind: ActorKind
    actorId?: string
    kind: string
    target?: string
    title: string
    summary?: string
    detail?: Record<string, unknown>
    ok?: boolean
    /** Still running: left unfinished, to be updated. */
    running?: boolean
}

export const insertActivity = async (db: Queryable, a: NewActivity) =>
    Number(
        (
            await db.query<{ id: string | number }>(
                `insert into activity (actor_kind, actor_id, kind, target, title, summary, detail, ok, finished_at)
                 values ($1, $2, $3, $4, $5, $6, $7, $8, case when $9 then null else now() end) returning id`,
                [
                    a.actorKind,
                    a.actorId ?? null,
                    a.kind,
                    a.target ?? null,
                    a.title,
                    a.summary ?? null,
                    JSON.stringify(a.detail ?? {}),
                    a.ok ?? null,
                    a.running ?? false,
                ],
            )
        )[0]!.id,
    )

export type ActivityPatch = { title?: string; summary?: string; detail?: Record<string, unknown>; ok?: boolean; finished?: boolean }

export const updateActivity = async (db: Queryable, id: number, p: ActivityPatch) => {
    await db.query(
        `update activity set title = coalesce($2, title), summary = coalesce($3, summary), detail = coalesce($4::jsonb, detail),
             ok = coalesce($5, ok), finished_at = case when $6 then now() else finished_at end
          where id = $1`,
        [id, p.title ?? null, p.summary ?? null, p.detail ? JSON.stringify(p.detail) : null, p.ok ?? null, p.finished ?? false],
    )
}

/** Which rows a list holds: of these kinds (all without), by someone whose name or handle holds `actor`, failed only. */
export type ActivityFilter = { kinds?: readonly string[]; actor?: string; failedOnly?: boolean }

const filterSql = (f: ActivityFilter, params: unknown[]) => {
    const param = (value: unknown) => (params.push(value), `$${params.length}`)
    const where: string[] = []
    if (f.kinds) where.push(`a.kind = any(${param(f.kinds)}::text[])`)
    if (f.actor) {
        const like = param(`%${f.actor.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)
        where.push(`(p.name ilike ${like} or p.handle ilike ${like})`)
    }
    if (f.failedOnly) where.push('a.ok = false')
    return where.length ? `where ${where.join(' and ')}` : ''
}

/** A page of rows, newest first. */
export const listActivity = async (db: Queryable, o: ActivityFilter & { limit: number; offset?: number }) => {
    const params: unknown[] = []
    const where = filterSql(o, params)
    params.push(o.limit, o.offset ?? 0)
    return (
        await db.query<Row>(`${SELECT} ${where} order by a.at desc, a.id desc limit $${params.length - 1} offset $${params.length}`, params)
    ).map(toRow)
}

export const countActivity = async (db: Queryable, f: ActivityFilter = {}) => {
    const params: unknown[] = []
    const where = filterSql(f, params)
    return Number(
        (
            await db.query<{ n: string | number }>(
                `select count(*) as n from activity a left join players p on p.id = a.actor_id ${where}`,
                params,
            )
        )[0]!.n,
    )
}

export const activityById = async (db: Queryable, id: number) => {
    const rows = await db.query<Row>(`${SELECT} where a.id = $1`, [id])
    return rows[0] && toRow(rows[0])
}

/** Rows kept a year; a run's log lines (`detail.log`) 90 days. Returns how many rows went, and how many lost their log. */
export const trimActivity = async (db: Queryable) => {
    const deleted = await db.query(`delete from activity where at < now() - interval '1 year' returning 1`)
    const trimmed = await db.query(
        `update activity set detail = detail - 'log' where at < now() - interval '90 days' and detail ? 'log' returning 1`,
    )
    return { deleted: deleted.length, trimmed: trimmed.length }
}

/**
 * At start: the runs a stop cut off (still unfinished, as only this server's runs are) end as interrupted, failed and
 * marked so in their detail. Returns how many.
 */
export const markInterrupted = async (db: Queryable) =>
    (
        await db.query(
            `update activity set finished_at = now(), ok = false, title = regexp_replace(title, ' running$', '') || ' interrupted',
                 detail = detail || '{"interrupted": true}'
              where finished_at is null returning 1`,
        )
    ).length

/** Whether a maintenance update (not a build only) started at or after `since` and wasn't interrupted. */
export const ranUpdateSince = async (db: Queryable, since: Date) =>
    (
        await db.query(
            `select 1 from activity where kind = 'maintenance' and detail->>'job' = 'update' and not detail ? 'interrupted' and at >= $1 limit 1`,
            [since.toISOString()],
        )
    ).length > 0
