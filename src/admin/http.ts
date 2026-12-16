// Admin routes for scripts and cron: `Authorization: Bearer <admin.token>`. Without `admin.token` they do not exist.
import { createHash, timingSafeEqual } from 'node:crypto'

import express, { type NextFunction, type Request, type Response, type Router } from 'express'

import type { Cleanup, Jobs } from './jobs.js'
import type { Maintenance } from './maintenance.js'
import type { Status } from './status.js'

export type AdminActions = {
    maintenance: Maintenance
    /** The queue maintenance and cleanup run on: a deploy drains it first. */
    jobs: Jobs
    /** The cleanup runs (with a database). */
    cleanup?: Cleanup
    /** The git commit the server runs. */
    commit?: string
    /** Reads catalog.json again and serves it; returns the number of songs. */
    reloadCatalog: () => Promise<number>
    /** The server's status and health, given with the maintenance status. */
    status?: Status
}

const digest = (text: string) => createHash('sha256').update(text).digest()

export const createAdminRouter = (token: string | undefined, actions: AdminActions): Router => {
    const router = express.Router()
    if (!token) return router
    const expected = digest(token)
    const authorize = (req: Request, res: Response, next: NextFunction) => {
        const given = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1]
        if (given !== undefined && timingSafeEqual(digest(given), expected)) return next()
        res.status(401).json({ error: 'needs Authorization: Bearer <admin.token>' })
    }
    router.use('/admin', authorize)
    // The maintenance's status at the top, as before the jobs; then the queue, the cleanup's status, the commit.
    router.get('/admin/status', (_req, res, next) => {
        const status = {
            ...actions.maintenance.status(),
            jobs: actions.jobs.status(),
            ...(actions.cleanup ? { cleanup: actions.cleanup.status() } : {}),
            ...(actions.commit ? { commit: actions.commit } : {}),
        }
        if (!actions.status) return void res.json(status)
        actions.status.report().then((health) => res.json({ ...status, health }), next)
    })
    router.post('/admin/maintenance', (_req, res) => {
        const started = actions.maintenance.start('admin endpoint')
        res.status(started ? 202 : 409).json({ started, status: actions.maintenance.status() })
    })
    const { cleanup } = actions
    if (cleanup)
        router.post('/admin/cleanup', (_req, res) => {
            const started = cleanup.start('admin endpoint')
            res.status(started ? 202 : 409).json({ started, status: cleanup.status() })
        })
    // A deploy: drain, wait while `running` is set, restart; a failed deploy undrains.
    router.post('/admin/drain', (_req, res) => void res.json(actions.jobs.drain()))
    router.post('/admin/undrain', (_req, res) => void res.json(actions.jobs.undrain()))
    router.post('/admin/reload', (_req, res) => {
        actions.reloadCatalog().then(
            (songs) => res.json({ songs }),
            (error: unknown) => res.status(500).json({ error: error instanceof Error ? error.message : String(error) }),
        )
    })
    return router
}
