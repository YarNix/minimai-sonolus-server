// The HTTP app: request middleware, /healthz, /robots.txt, replay and built files, the Sonolus routes, the web UI
// (with link previews).
import { SonolusRedirectShare, SonolusSpaShare } from '@sonolus/express'
import express from 'express'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { CatalogState } from './parts/catalog.js'
import type { Database } from '../db/database.js'
import type { SonolusApp } from './parts/sonolus.js'

import { sessionsPerRequest } from './requestSessions.js'
import { watchableReplayFile } from '../db/results.js'
import { replayObject } from '../results/results.js'
import { redirectTo } from '../files/route.js'
import type { AppDeps } from './appDeps.js'
import { openGraphRouter, sonolusPreviews } from './openGraph.js'

/** The front page, and posts', engines', resources' and players' pages; nothing else (levels and playlists stay out). No AI training. */
export const ROBOTS_TXT = [
    'User-agent: *',
    'Content-Signal: search=yes, ai-train=no',
    'Allow: /$',
    ...['posts', 'engines', 'skins', 'particles', 'effects', 'backgrounds', 'users'].map((type) => `Allow: /${type}/`),
    'Disallow: /',
    '',
].join('\n')

/** What this screen uses. */
export type HttpParts = {
    sonolus: SonolusApp
    catalogState: CatalogState
    db?: Database
    deps: Pick<AppDeps, 'config' | 'onErrorResponse' | 'publisher' | 'share' | 'status' | 'store' | 'commit' | 'adminRoutes'>
}

export const createHttp = (parts: HttpParts) => {
    const { sonolus, catalogState, db, deps } = parts
    const app = express()
    app.use(sessionsPerRequest)
    const onErrorResponse = deps.onErrorResponse
    if (onErrorResponse)
        app.use((req, res, next) => {
            const started = Date.now()
            res.on('finish', () => {
                if (res.statusCode >= 400)
                    onErrorResponse(`${res.statusCode} ${req.method} ${req.originalUrl} (${Date.now() - started} ms)`)
            })
            next()
        })
    // For an outside uptime monitor and the deploy: 200 unless the status is Down, and only the running commit beside it.
    app.get('/healthz', (_req, res, next) => {
        const commit = deps.commit ? { commit: deps.commit } : {}
        if (!deps.status) return void res.json({ ok: true, ...commit })
        deps.status.report().then((r) => res.status(r.state === 'down' ? 503 : 200).json({ ok: r.state !== 'down', ...commit }), next)
    })
    app.get('/robots.txt', (_req, res) => {
        res.type('text/plain').set('Cache-Control', 'public, max-age=86400').send(ROBOTS_TXT)
    })
    if (deps.adminRoutes) app.use(deps.adminRoutes)
    if (db) {
        // A stored replay's files, for watching it: only the files of a replay that can be watched are served, from the
        // bucket once copied there.
        const serveReplayFile = async (kind: 'replay_data' | 'replay_configuration', key: string, res: express.Response) => {
            const file = /^[0-9a-f]{40}$/.test(key) ? await watchableReplayFile(db, kind, key) : undefined
            if (!file) return void res.status(404).end()
            const publisher = deps.publisher
            if (publisher && file.bucketObject) return redirectTo(res, publisher.urlOf(file.bucketObject))
            const stored = await deps.store.get(replayObject(kind, key))
            if (!stored) return void res.status(404).end()
            res.set({
                'content-type': 'application/octet-stream',
                'content-length': String(stored.size),
                'cache-control': 'public, max-age=31536000, immutable',
            })
            stored.stream.pipe(res)
            void publisher?.publish(kind, key)
        }
        // `/files/replay/data/<sha1>` and `/files/replay/configuration/<sha1>`, before the catalog's files.
        app.get('/files/replay/:item/:key', (req, res, next) => {
            const { item, key } = req.params
            if (item !== 'data' && item !== 'configuration') return void res.status(404).end()
            serveReplayFile(item === 'data' ? 'replay_data' : 'replay_configuration', key, res).catch(next)
        })
    }
    app.get('/files/:type/:item/:key', (req, res) => catalogState.current().files.handler(req, res))
    app.use(sonolus.router)
    // An upload over the limits (ADMIN_UPLOAD_BYTES, four files) is refused before it is read whole.
    app.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
        const code = (error as { code?: string } | undefined)?.code
        if (code === 'LIMIT_FILE_SIZE') return void res.status(413).end()
        if (code?.startsWith('LIMIT_')) return void res.status(400).end()
        next(error)
    })
    if (deps.share?.mode === 'spa') {
        // An item's page carries its own link preview tags; anything else, or an item not found, gets the generic page.
        const preview = sonolusPreviews({ sonolus, catalogState, db })
        app.use(openGraphRouter({ publicPath: deps.share.publicPath, address: deps.config.address, preview, log: console.error }))
        // The web UI once it's built: a first build can land after the server starts (a deploy builds it then), so its
        // index.html is looked for on each request; until then the request goes on, to a plain 404.
        const spa = new SonolusSpaShare(deps.share.publicPath).router
        const index = join(deps.share.publicPath, 'index.html')
        // The web UI's watch pages, which the share doesn't know: the page as for an item's, not a 404.
        app.get(['/levels/:name/watch', '/replays/:name/watch'], (_req, res, next) => (existsSync(index) ? res.sendFile(index) : next()))
        app.use((req, res, next) => (existsSync(index) ? spa(req, res, next) : next()))
    }
    if (deps.share?.mode === 'redirect') app.use(new SonolusRedirectShare(deps.share.root).router)
    return app
}
