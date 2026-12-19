// The server's status and health, for the status post, /healthz and GET /admin/status: the server itself, the
// database (health, size, largest tables), the public bucket (health, size by kind, from our own `resources` rows)
// and local disks. A report is kept 5 minutes; the bucket write probe and Drive are checked at most hourly. A change
// of state (OK, Warning, Down) writes one `health.change` activity row.
import { statfs } from 'node:fs/promises'

import type { Queryable } from '../db/database.js'
import type { ObjectStore } from '../storage/objectStore.js'
import type { Activity } from './activity.js'
import { labelled, labelledLocalized, literal, localized, timeRelative } from '../sonolus/text.js'

export const STATUS_POST = 'status'

/** The status post's action, for `status.run`: check everything again now. */
export const STATUS_ACTIONS = {
    refresh: { title: { en: 'Check now', ja: '今すぐ確認' }, icon: 'restore' as const, requireConfirmation: false, options: {} },
}

const REPORT_MS = 5 * 60_000
const HOURLY_MS = 60 * 60_000
/** Over this share of a limit: Warning. */
const NEAR_LIMIT = 0.8
/** Slower than this, the database is a Warning. */
const SLOW_MS = 300
/** Less free than this share of a disk: Warning. */
const LOW_DISK = 0.1

export type Health = 'ok' | 'warning' | 'down'
const HEALTH_NAMES: Record<Health, string> = { ok: 'OK', warning: 'Warning', down: 'Down' }
export const healthName = (h: Health) => HEALTH_NAMES[h]

export type StatusDeps = {
    db?: Queryable
    /** The public bucket: its address (for a HEAD of a file we copied there) and its store (for the write probe). */
    bucket?: { publicUrl: string; store: ObjectStore }
    /** Whether a public address answers; a HEAD request by default. */
    head?: (url: string) => Promise<boolean>
    catalog: () => { songs: number; levels: number; unbuildable: number; hidden: number }
    /** The local folders whose disks to watch (the store, the catalog). */
    disks: { label: string; path: string }[]
    limits: { databaseBytes: number; bucketBytes: number }
    /** The maintenance runs, when there are any: the last run and the next. */
    maintenance?: { status: () => { running: boolean; finishedAt?: string; ok?: boolean; nextRun?: string } }
    ffmpeg?: () => Promise<boolean>
    /** Whether Drive answers (a cheap listing), checked at most hourly. */
    drive?: () => Promise<boolean>
    activity?: Activity
    now?: () => number
    /** The git commit the server runs. */
    version?: string
}

export type StatusReport = {
    state: Health
    checkedAt: number
    problems: string[]
    server: {
        version: string
        uptimeSeconds: number
        node: string
        rssBytes: number
        heapBytes: number
        catalog: { songs: number; levels: number; unbuildable: number; hidden: number }
        maintenance?: { running: boolean; lastRun?: string; lastOk?: boolean; nextRun?: string }
        sessions?: number
        ffmpeg?: boolean
        drive?: boolean
    }
    database?: {
        ok: boolean
        latencyMs: number
        sizeBytes: number
        limitBytes: number
        largest: { table: string; bytes: number }[]
        rows: Record<string, number>
        lastMigration?: string
        error?: string
    }
    bucket?: {
        ok: boolean
        writable?: boolean
        bytes: number
        limitBytes: number
        byKind: { kind: string; files: number; bytes: number }[]
        error?: string
    }
    disks: { label: string; freeBytes: number; totalBytes: number }[]
}

const defaultHead = async (url: string) => {
    try {
        return (await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(10_000) })).ok
    } catch {
        return false
    }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

const databaseReport = async (db: Queryable, limitBytes: number): Promise<NonNullable<StatusReport['database']>> => {
    try {
        const times: number[] = []
        for (let i = 0; i < 3; i++) {
            const started = performance.now()
            await db.query('select 1')
            times.push(performance.now() - started)
        }
        const [size] = await db.query<{ n: string | number }>('select pg_database_size(current_database()) as n')
        const largest = await db.query<{ relname: string; n: string | number }>(
            `select c.relname, pg_total_relation_size(c.oid) as n from pg_class c join pg_namespace s on s.oid = c.relnamespace
              where s.nspname = 'public' and c.relkind = 'r' order by 2 desc limit 5`,
        )
        const rows = await db.query<{ relname: string; n: string | number }>(
            `select c.relname, c.reltuples as n from pg_class c join pg_namespace s on s.oid = c.relnamespace
              where s.nspname = 'public' and c.relname in ('replays', 'players', 'resources')`,
        )
        const [last] = await db.query<{ version: string; name: string }>(
            'select version, name from supabase_migrations.schema_migrations order by version desc limit 1',
        )
        return {
            ok: true,
            latencyMs: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
            sizeBytes: Number(size!.n),
            limitBytes,
            largest: largest.map((r) => ({ table: r.relname, bytes: Number(r.n) })),
            rows: Object.fromEntries(rows.map((r) => [r.relname, Math.max(0, Math.round(Number(r.n)))])),
            ...(last ? { lastMigration: `${last.version}_${last.name}` } : {}),
        }
    } catch (error) {
        return { ok: false, latencyMs: 0, sizeBytes: 0, limitBytes, largest: [], rows: {}, error: message(error) }
    }
}

export const createStatus = (deps: StatusDeps) => {
    const now = deps.now ?? Date.now
    const head = deps.head ?? defaultHead
    let last: StatusReport | undefined
    let hourly: { at: number; writable?: boolean; drive?: boolean } | undefined
    let state: Health | undefined

    /** The bucket write probe and Drive: at most hourly. */
    const hourlyChecks = async () => {
        if (hourly && now() - hourly.at < HOURLY_MS) return hourly
        const probe = async (store: ObjectStore) => {
            try {
                await store.put('health/probe', Buffer.from(String(now())), { contentType: 'text/plain' })
                await store.delete('health/probe')
                return true
            } catch {
                return false
            }
        }
        hourly = {
            at: now(),
            ...(deps.bucket ? { writable: await probe(deps.bucket.store) } : {}),
            ...(deps.drive ? { drive: await deps.drive().catch(() => false) } : {}),
        }
        return hourly
    }

    const bucketReport = async (db: Queryable | undefined, writable: boolean | undefined): Promise<StatusReport['bucket']> => {
        if (!deps.bucket) return undefined
        const limitBytes = deps.limits.bucketBytes
        try {
            const byKind = db
                ? (
                      await db.query<{ kind: string; files: string | number; bytes: string | number }>(
                          'select kind, count(*) as files, coalesce(sum(size), 0) as bytes from resources where resc_object is not null group by kind order by kind',
                      )
                  ).map((r) => ({ kind: r.kind, files: Number(r.files), bytes: Number(r.bytes) }))
                : []
            const [known] = db
                ? await db.query<{ resc_object: string }>(
                      'select resc_object from resources where resc_object is not null order by key limit 1',
                  )
                : []
            const ok = known ? await head(`${deps.bucket.publicUrl.replace(/\/$/, '')}/${known.resc_object}`) : true
            return {
                ok: ok && writable !== false,
                ...(writable === undefined ? {} : { writable }),
                bytes: byKind.reduce((n, k) => n + k.bytes, 0),
                limitBytes,
                byKind,
            }
        } catch (error) {
            return { ok: false, bytes: 0, limitBytes, byKind: [], error: message(error) }
        }
    }

    const check = async (): Promise<StatusReport> => {
        const { db } = deps
        const checks = await hourlyChecks()
        const [database, bucket, sessions, ffmpeg, disks] = await Promise.all([
            db ? databaseReport(db, deps.limits.databaseBytes) : undefined,
            bucketReport(db, checks.writable),
            db
                ? db.query<{ n: string | number }>('select count(*) as n from sessions where expires_at > now()').then(
                      ([r]) => Number(r!.n),
                      () => undefined,
                  )
                : undefined,
            deps.ffmpeg?.().catch(() => false),
            Promise.all(
                deps.disks.map(async (d) => {
                    const s = await statfs(d.path).catch(() => undefined)
                    return s ? [{ label: d.label, freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize }] : []
                }),
            ).then((all) => all.flat()),
        ])
        const m = deps.maintenance?.status()
        const memory = process.memoryUsage()
        const problems: string[] = []
        let worst: Health = 'ok'
        const flag = (h: Health, problem: string) => {
            problems.push(problem)
            if (h === 'down' || worst === 'ok') worst = h
        }
        if (database && !database.ok) flag('down', `Database failing: ${database.error}`)
        if (database?.ok && database.latencyMs > SLOW_MS) flag('warning', `Database slow: ${database.latencyMs} ms`)
        if (database?.ok && database.sizeBytes > NEAR_LIMIT * database.limitBytes)
            flag('warning', `Database at ${percent(database.sizeBytes, database.limitBytes)} of its limit`)
        if (bucket && !bucket.ok)
            flag(
                'down',
                `Bucket failing${bucket.error ? `: ${bucket.error}` : bucket.writable === false ? ': not writable' : ': a file did not answer'}`,
            )
        if (bucket && bucket.bytes > NEAR_LIMIT * bucket.limitBytes)
            flag('warning', `Bucket at ${percent(bucket.bytes, bucket.limitBytes)} of its limit`)
        if (checks.drive === false) flag('warning', 'Drive not answering')
        if (ffmpeg === false) flag('warning', 'ffmpeg not found')
        for (const d of disks) if (d.freeBytes < LOW_DISK * d.totalBytes) flag('warning', `Disk ${d.label} low: ${size(d.freeBytes)} free`)
        return {
            state: worst,
            checkedAt: now(),
            problems,
            server: {
                version: deps.version ?? 'unknown',
                uptimeSeconds: Math.round(process.uptime()),
                node: process.version,
                rssBytes: memory.rss,
                heapBytes: memory.heapUsed,
                catalog: deps.catalog(),
                ...(m
                    ? {
                          maintenance: {
                              running: m.running,
                              ...(m.finishedAt ? { lastRun: m.finishedAt, lastOk: m.ok === true } : {}),
                              ...(m.nextRun ? { nextRun: m.nextRun } : {}),
                          },
                      }
                    : {}),
                ...(sessions === undefined ? {} : { sessions }),
                ...(ffmpeg === undefined ? {} : { ffmpeg }),
                ...(checks.drive === undefined ? {} : { drive: checks.drive }),
            },
            ...(database ? { database } : {}),
            ...(bucket ? { bucket } : {}),
            disks,
        }
    }

    return {
        /** The report last made, if any (the status post's tag shows it). */
        current: () => last,
        /** The latest report, checked again when older than 5 minutes or with `force`. */
        report: async (o: { force?: boolean } = {}) => {
            if (!o.force && last && now() - last.checkedAt < REPORT_MS) return last
            if (o.force) hourly = undefined
            last = await check()
            const before = state ?? 'ok'
            state = last.state
            if (last.state !== before)
                await deps.activity?.write({
                    actor: 'server',
                    kind: 'health.change',
                    title: `Health: ${healthName(before)} → ${healthName(last.state)}`,
                    ...(last.problems.length ? { summary: last.problems.join('\n') } : {}),
                    detail: { before, after: last.state },
                    ok: last.state === 'ok',
                })
            return last
        },
    }
}

export type Status = ReturnType<typeof createStatus>

const size = (bytes: number) =>
    bytes >= 1024 ** 3
        ? `${(bytes / 1024 ** 3).toFixed(1)} GB`
        : bytes >= 1024 ** 2
          ? `${(bytes / 1024 ** 2).toFixed(1)} MB`
          : `${Math.round(bytes / 1024)} KB`
const percent = (part: number, whole: number) => `${Math.round((100 * part) / whole)}%`
const duration = (seconds: number) => {
    const d = Math.floor(seconds / 86400)
    const h = Math.floor((seconds % 86400) / 3600)
    const m = Math.floor((seconds % 3600) / 60)
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}

const en = (text: string) => localized({ en: text })
const number = (n: number) => n.toLocaleString('en-US')
const count = (n: number, one: string, many = `${one}s`) => `${number(n)} ${n === 1 ? one : many}`
const used = (part: number, whole: number) => `${size(part)} of ${size(whole)} (${percent(part, whole)})`

/**
 * The status post's description, laid out like the other admin posts: the health and its problems, then a block per
 * part (the server, the catalog, maintenance, the database, the bucket, the disks), times as the app shows them.
 */
export const statusLines = (r: StatusReport): string[] => {
    const s = r.server
    const c = s.catalog
    const m = s.maintenance
    const blocks: string[][] = [
        [
            en(`${healthName(r.state)} · checked`),
            timeRelative(r.checkedAt),
            ...(r.problems.length ? [en('Problems'), ...r.problems.map((p) => literal(`✗ ${p}`))] : []),
        ],
        [
            '#SERVER',
            labelled('#VERSION', s.version),
            labelledLocalized({ en: 'Up' }, duration(s.uptimeSeconds)),
            labelledLocalized({ en: 'Node' }, s.node),
            labelledLocalized({ en: 'Memory' }, `${size(s.rssBytes)} (heap ${size(s.heapBytes)})`),
            ...(s.sessions === undefined ? [] : [labelledLocalized({ en: 'Sessions' }, `${number(s.sessions)} active`)]),
            ...(s.ffmpeg === undefined ? [] : [labelledLocalized({ en: 'ffmpeg' }, s.ffmpeg ? 'Found' : 'Missing')]),
            ...(s.drive === undefined ? [] : [labelledLocalized({ en: 'Drive' }, s.drive ? 'Answering' : 'Not answering')]),
        ],
        [
            en('Catalog'),
            literal(`${count(c.songs, 'song')}, ${count(c.levels, 'level')}`),
            literal(`${number(c.unbuildable)} unbuildable, ${count(c.hidden, 'hidden song')}`),
        ],
        m
            ? [
                  '#MAINTENANCE',
                  ...(m.running
                      ? [en('Running')]
                      : m.lastRun
                        ? [en(m.lastOk ? 'Idle · last run finished' : 'Failed · last run'), timeRelative(Date.parse(m.lastRun))]
                        : [en('Not run since the server started')]),
                  ...(m.nextRun ? [en('Next run'), timeRelative(Date.parse(m.nextRun))] : [en('No schedule (admin.maintenanceSchedule)')]),
              ]
            : [],
        r.database
            ? [
                  en('Database'),
                  r.database.ok
                      ? en(`OK · ${number(r.database.latencyMs)} ms`)
                      : labelledLocalized({ en: 'Failing' }, r.database.error ?? 'no answer'),
                  labelledLocalized({ en: 'Size' }, used(r.database.sizeBytes, r.database.limitBytes)),
                  ...(r.database.largest.length
                      ? [labelledLocalized({ en: 'Largest' }, r.database.largest.map((t) => `${t.table} ${size(t.bytes)}`).join(', '))]
                      : []),
                  ...(Object.keys(r.database.rows).length
                      ? [
                            labelledLocalized(
                                { en: 'Rows (estimated)' },
                                Object.entries(r.database.rows)
                                    .map(([t, n]) => `${t} ${number(n)}`)
                                    .join(', '),
                            ),
                        ]
                      : []),
                  ...(r.database.lastMigration ? [labelledLocalized({ en: 'Last migration' }, r.database.lastMigration)] : []),
              ]
            : [],
        r.bucket
            ? [
                  en('Bucket'),
                  en(
                      `${r.bucket.ok ? 'OK' : 'Failing'}${r.bucket.writable === undefined ? '' : r.bucket.writable ? ' · writable' : ' · not writable'}`,
                  ),
                  labelledLocalized({ en: 'Size' }, used(r.bucket.bytes, r.bucket.limitBytes)),
                  ...r.bucket.byKind.map((k) => literal(`${k.kind}: ${count(k.files, 'file')}, ${size(k.bytes)}`)),
              ]
            : [],
        r.disks.length
            ? [en('Disks'), ...r.disks.map((d) => labelledLocalized({ en: d.label }, `${size(d.freeBytes)} free of ${size(d.totalBytes)}`))]
            : [],
    ]
    return blocks.filter((block) => block.length > 0).flatMap((block, i) => (i === 0 ? block : ['', ...block]))
}
