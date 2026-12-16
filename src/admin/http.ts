// Admin routes for scripts and cron: `Authorization: Bearer <admin.token>`. Without `admin.token` they do not exist.
import { createHash, timingSafeEqual } from 'node:crypto'

import express, { type NextFunction, type Request, type Response, type Router } from 'express'

import type { Maintenance } from './maintenance.js'
import type { Status } from './status.js'

export type AdminActions = {
    maintenance: Maintenance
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
    router.get('/admin/status', (_req, res, next) => {
        const maintenance = actions.maintenance.status()
        if (!actions.status) return void res.json(maintenance)
        actions.status.report().then((health) => res.json({ ...maintenance, health }), next)
    })
    router.post('/admin/maintenance', (_req, res) => {
        const started = actions.maintenance.start('admin endpoint')
        res.status(started ? 202 : 409).json({ started, status: actions.maintenance.status() })
    })
    router.post('/admin/reload', (_req, res) => {
        actions.reloadCatalog().then(
            (songs) => res.json({ songs }),
            (error: unknown) => res.status(500).json({ error: error instanceof Error ? error.message : String(error) }),
        )
    })
    return router
}
