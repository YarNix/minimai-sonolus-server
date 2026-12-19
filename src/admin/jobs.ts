// The server's jobs, maintenance and cleanup, on one queue: one runs at a time, and a job due while another runs
// waits for it (cleanup sweeps files a maintenance may be building). A deploy drains the queue first: nothing new
// starts, and it waits for the job running.
import type { Activity, Actor } from './activity.js'

export type JobName = 'maintenance' | 'cleanup'

export type JobsStatus = { drained: boolean; running?: JobName; waiting: JobName[] }

export class Jobs {
    private tail: Promise<unknown> = Promise.resolve()
    private active: JobName | undefined
    private waiting: { name: JobName }[] = []
    private drained = false

    /**
     * Queues `run` behind the jobs before it, unless drained or `name` already runs or waits. Returns when it ran (or
     * was dropped by a drain), with its error if it threw; undefined when refused.
     */
    add(name: JobName, run: () => Promise<void>): Promise<void> | undefined {
        if (this.drained || this.active === name || this.waiting.some((w) => w.name === name)) return undefined
        const entry = { name }
        this.waiting.push(entry)
        const turn = this.tail.then(async () => {
            const at = this.waiting.indexOf(entry)
            if (at < 0) return
            this.waiting.splice(at, 1)
            this.active = name
            try {
                await run()
            } finally {
                this.active = undefined
            }
        })
        this.tail = turn.catch(() => undefined)
        return turn
    }

    status(): JobsStatus {
        return { drained: this.drained, ...(this.active ? { running: this.active } : {}), waiting: this.waiting.map((w) => w.name) }
    }

    /** Starts nothing new and drops the jobs waiting; the one running goes on. */
    drain(): JobsStatus {
        this.drained = true
        this.waiting = []
        return this.status()
    }

    undrain(): JobsStatus {
        this.drained = false
        return this.status()
    }
}

/** Who a run's activity row names when no player started it: the server at start, the schedule, else a script. */
export const actorOf = (trigger: string): Actor =>
    trigger === 'start' ? 'server' : trigger === 'schedule' || trigger === 'catch-up' ? 'schedule' : 'script'

export type CleanupStatus = {
    running: boolean
    trigger?: string
    startedAt?: string
    finishedAt?: string
    ok?: boolean
    /** The counts of what went, one line. */
    summary?: string
    error?: string
    nextRun?: string
}

/** The cleanup's runs (`runCleanup`), on the jobs' queue, each an activity row. */
export class Cleanup {
    private state: CleanupStatus = { running: false }
    private current: Promise<void> | undefined
    private jobs: Jobs
    private now: () => Date
    private onLog: (line: string) => void
    private activity?: Activity

    constructor(
        private work: () => Promise<string>,
        options: { jobs?: Jobs; activity?: Activity; now?: () => Date; onLog?: (line: string) => void } = {},
    ) {
        this.jobs = options.jobs ?? new Jobs()
        this.now = options.now ?? (() => new Date())
        this.onLog = options.onLog ?? ((line) => console.log(line))
        if (options.activity) this.activity = options.activity
    }

    status(): CleanupStatus {
        return { ...this.state }
    }

    setNextRun(at: Date | undefined) {
        if (at) this.state.nextRun = at.toISOString()
        else delete this.state.nextRun
    }

    /** Queues a run unless one runs or waits, or the jobs are drained; returns whether it did. Never throws. */
    start(trigger: string, actor?: Actor): boolean {
        if (this.current) return false
        const turn = this.jobs.add('cleanup', () => this.run(trigger, actor ?? actorOf(trigger)))
        if (!turn) return false
        this.current = turn.finally(() => (this.current = undefined))
        return true
    }

    /** The run waiting or in progress, for tests. */
    get running() {
        return this.current
    }

    private async run(trigger: string, actor: Actor) {
        const { nextRun } = this.state
        this.state = { running: true, trigger, startedAt: this.now().toISOString(), ...(nextRun ? { nextRun } : {}) }
        const row = await this.activity?.write({ actor, kind: 'cleanup', title: 'Cleanup running', detail: { trigger } }, { running: true })
        try {
            this.state.summary = await this.work()
            this.state.ok = true
        } catch (error) {
            this.state.ok = false
            this.state.error = error instanceof Error ? error.message : String(error)
            this.onLog(`cleanup failed: ${this.state.error}`)
        } finally {
            this.state.running = false
            this.state.finishedAt = this.now().toISOString()
            if (row !== undefined)
                await this.activity!.update(row, {
                    title: this.state.ok ? 'Cleanup finished' : `Cleanup failed: ${this.state.error}`,
                    ...(this.state.summary ? { summary: this.state.summary } : {}),
                    // The error kept apart from the title, which the log shows only as `Cleanup`.
                    ...(this.state.ok ? {} : { detail: { trigger, error: this.state.error } }),
                    ok: this.state.ok === true,
                    finished: true,
                })
        }
    }
}
