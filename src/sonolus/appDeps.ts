// What `createApp` is given: the catalog, storage and files, sign-in, the admin's tools, results. Screens take a `Pick`
// of the fields they use.
import type { Router } from 'express'

import type { Activity } from '../admin/activity.js'
import type { SessionStore } from '../admin/sessions.js'
import type { SonolusAdminDeps } from '../admin/sonolus.js'
import type { Status } from '../admin/status.js'
import type { Catalog } from '../catalog/schema.js'
import type { Config, ShareConfig } from '../config.js'
import type { Database } from '../db/database.js'
import type { LevelOverride, SongOverrides } from '../db/overrides.js'
import type { Post } from '../db/posts.js'
import type { Retention } from '../db/retention.js'
import type { Builders } from '../files/builders.js'
import type { Publisher } from '../files/publish.js'
import type { ResourceIndex } from '../files/route.js'
import type { UploadTools } from '../files/uploads.js'
import type { ResultMode } from '../results/results.js'
import type { ObjectStore } from '../storage/objectStore.js'

export type AppDeps = {
    config: Pick<Config, 'address' | 'packDir'> & Partial<Pick<Config, 'coverCdns' | 'engine'>>
    catalog: Catalog
    store: ObjectStore
    builders: Builders
    resources?: ResourceIndex
    /** Copies served files to the bucket (R2), and redirects to them there. */
    publisher?: Publisher
    onBuildError?: (error: unknown) => void
    /** Called for each response with a 4xx or 5xx status. */
    onErrorResponse?: (line: string) => void
    /**
     * What browsers get at `/` and `/<type>/...`: our build of sonolus-server-web (which calls the API under
     * `/sonolus/`), or a redirect to open.sonolus.com. Mounted last: the web UI answers any other path (as a 404).
     */
    share?: ShareConfig
    /** The git commit the server runs: `/healthz` answers it, so a deploy can tell the new version came up. */
    commit?: string
    /** The /admin routes for scripts and the deploy (src/admin/http.ts), answered before the web UI's pages. */
    adminRoutes?: Router
    /** Seeds random order. Defaults to a new seed per request: every request is a fresh shuffle (pages are independent draws). */
    shuffleSeed?: () => number
    /** Sonolus sign-in; also given by `admin`. Without either the server has no sign-in. */
    sessions?: SessionStore
    /** The admin post (its sessions also turn on sign-in), and hiding songs from a level (with results' database). */
    admin?: SonolusAdminDeps
    /** The songs an admin hid (from the database): none of their levels are served. */
    hiddenSongs?: Iterable<string>
    /** The posts at startup (`loadPosts`); posts need the results' database. */
    posts?: Post[]
    /** The activity log: every admin's and moderator's action writes a row. */
    activity?: Activity
    /** The server's status and health: the status post, and /healthz. */
    status?: Status
    /** The files admins put in place of Drive's, by song (from the database). */
    songOverrides?: Map<string, SongOverrides>
    /** The level data admins put in place of Drive's, by level name, with its notes (from the database). */
    levelOverrides?: Map<string, LevelOverride>
    /** What processes an admin's uploaded music, cover or preview. */
    uploadTools?: UploadTools
    /** Submitting results (replays), validated and kept in the database; needs sign-in. */
    results?: { db: Database; mode: ResultMode; retention?: Retention; log?: (line: string) => void }
}
