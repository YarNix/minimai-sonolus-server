// Maintenance: refresh the song data, ingest, and serve the new catalog, one run at a time, on the jobs' queue (behind
// a cleanup running). Each run is one activity row, written when it starts and updated after each step.
import type { Queryable } from '../db/database.js'
import { ranUpdateSince } from '../db/activity.js'
import type { Activity, Actor } from './activity.js'
import { Jobs, actorOf } from './jobs.js'
import { type Schedule, previousRun } from './schedule.js'

export type MaintenanceStep = {
    name: string
    /** Returns a one-line summary for the status. */
    run: (log: (line: string) => void) => Promise<string>
}

/**
 * What a run does. `update`: song data, build, then apply (`guarded`: only when the guards pass, else it stops staged;
 * `always`: an admin's "build and apply"). `build`: song data and build, then stage. `applyStaged`, `rollback` and
 * `reingest` (one song, by its Drive folder) apply what they name.
 */
export type MaintenanceJob =
    | { kind: 'update'; apply: 'guarded' | 'always' }
    | { kind: 'build' }
    | { kind: 'applyStaged' }
    | { kind: 'rollback'; runId: string }
    | { kind: 'reingest'; folderId: string; songKey: string }

export const SCHEDULED_JOB: MaintenanceJob = { kind: 'update', apply: 'guarded' }

export type MaintenanceStatus = {
    running: boolean
    trigger?: string
    startedAt?: string
    finishedAt?: string
    /** The step running now, or the one that failed. */
    step?: string
    ok?: boolean
    error?: string
    /** One line per finished step of the last run. */
    summary: string[]
    /** The last lines the steps logged. */
    log: string[]
    nextRun?: string
    job?: MaintenanceJob
}

const LOG_LINES = 200

export class Maintenance {
    private state: MaintenanceStatus = { running: false, summary: [], log: [] }
    private current: Promise<void> | undefined

    private jobs: Jobs
    private now: () => Date
    private onLog: (line: string) => void
    private activity?: Activity

    constructor(
        private steps: (job: MaintenanceJob, actor: Actor) => MaintenanceStep[],
        options: { jobs?: Jobs; now?: () => Date; onLog?: (line: string) => void; activity?: Activity } = {},
    ) {
        this.jobs = options.jobs ?? new Jobs()
        this.now = options.now ?? (() => new Date())
        this.onLog = options.onLog ?? ((line) => console.log(`maintenance: ${line}`))
        if (options.activity) this.activity = options.activity
    }

    status(): MaintenanceStatus {
        return { ...this.state, summary: [...this.state.summary], log: [...this.state.log] }
    }

    setNextRun(at: Date | undefined) {
        this.state.nextRun = at?.toISOString()
    }

    /**
     * Queues a run unless one runs or waits, or the jobs are drained; returns whether it did. The run itself never
     * throws. `actor`: who started it (a player); without one, the schedule for `schedule` and `catch-up`, else a script.
     */
    start(trigger: string, actor?: Actor, job: MaintenanceJob = SCHEDULED_JOB): boolean {
        if (this.current) return false
        const turn = this.jobs.add('maintenance', () => this.run(trigger, actor ?? actorOf(trigger), job))
        if (!turn) return false
        this.current = turn.finally(() => (this.current = undefined))
        return true
    }

    /** The run waiting or in progress, for tests. */
    get running() {
        return this.current
    }

    private async run(trigger: string, actor: Actor, job: MaintenanceJob) {
        this.state = { running: true, trigger, startedAt: this.now().toISOString(), summary: [], log: [], nextRun: this.state.nextRun, job }
        const row = await this.activity?.write(
            { actor, kind: 'maintenance', title: 'Maintenance running', detail: { trigger, job: job.kind } },
            { running: true },
        )
        const progress = (more: { title?: string; ok?: boolean; finished?: boolean } = {}) =>
            row === undefined
                ? undefined
                : this.activity!.update(row, {
                      summary: this.state.summary.join('\n'),
                      detail: { trigger, job: job.kind, log: this.state.log },
                      ...more,
                  })
        const log = (line: string) => {
            this.state.log.push(line)
            if (this.state.log.length > LOG_LINES) this.state.log.splice(0, this.state.log.length - LOG_LINES)
            this.onLog(line)
        }
        log(`started (${trigger})`)
        try {
            for (const step of this.steps(job, actor)) {
                this.state.step = step.name
                const summary = await step.run(log)
                this.state.summary.push(`${step.name}: ${summary}`)
                log(`${step.name}: ${summary}`)
                await progress()
            }
            this.state.ok = true
            this.state.step = undefined
        } catch (error) {
            this.state.ok = false
            this.state.error = error instanceof Error ? error.message : String(error)
            log(`failed at ${this.state.step}: ${this.state.error}`)
        } finally {
            this.state.running = false
            this.state.finishedAt = this.now().toISOString()
            await progress({
                title: this.state.ok ? 'Maintenance finished' : `Maintenance failed at ${this.state.step}: ${this.state.error}`,
                ok: this.state.ok === true,
                finished: true,
            })
        }
    }
}

/**
 * A maintenance the schedule missed (the server down or restarting at its time): when no update ran since the last
 * scheduled time, starts one (`catch-up`). Only the last time counts, so weeks missed run once. Returns whether it started.
 */
export const catchUp = async (db: Queryable, schedule: Schedule, maintenance: Maintenance, now = new Date()) =>
    !(await ranUpdateSince(db, previousRun(schedule, now))) && maintenance.start('catch-up')
