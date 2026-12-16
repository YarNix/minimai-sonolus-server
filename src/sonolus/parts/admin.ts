// The admin's tools: their dependencies (maintenance, catalog staging, reload), the activity log, and the edits that
// replace a song's files or a level's data. Exists without a database too (the activity log is still written); edits
// and hiding need one.
import type { Activity, ActivityEvent } from '../../admin/activity.js'
import { createEdits } from '../../admin/edit.js'
import type { SonolusAdminDeps } from '../../admin/sonolus.js'
import type { Database } from '../../db/database.js'
import type { UploadTools } from '../../files/uploads.js'
import type { Publisher } from '../../files/publish.js'
import type { ResourceIndex } from '../../files/route.js'
import type { ObjectStore } from '../../storage/objectStore.js'
import { oncePerRequest } from '../requestSessions.js'
import type { CatalogState } from './catalog.js'

export type AdminDeps = {
    admin?: SonolusAdminDeps
    activity?: Activity
    db?: Database
    catalogState: CatalogState
    store: ObjectStore
    resources: ResourceIndex
    uploadTools?: UploadTools
    publisher?: Publisher
}

export const createAdmin = (deps: AdminDeps) => {
    const { db, catalogState } = deps
    // Its sessions answer `user` once per session within a request (the same wrapper as `auth.sessions` for the same
    // store; see requestSessions.ts).
    const admin = deps.admin && { ...deps.admin, sessions: oncePerRequest(deps.admin.sessions) }
    /** Writes an action to the activity log (nothing without one). */
    const record = (e: ActivityEvent) => void deps.activity?.write(e)
    return {
        admin,
        record,
        /** Hiding a song and replacing its files are kept in the database, so they need one, and an admin. */
        canHide: !!(admin && db),
        edits:
            admin && db
                ? createEdits({
                      db,
                      store: deps.store,
                      tools: deps.uploadTools ?? {},
                      resources: deps.resources,
                      // Written here, then the view rebuilt (setters on the catalog state come later).
                      overrides: catalogState.overrides,
                      levelOverrides: catalogState.levelOverrides,
                      levelsChanged: catalogState.rebuildView,
                      publisher: deps.publisher,
                      log: admin.log ?? (() => undefined),
                      record,
                  })
                : undefined,
        /** The level an Edit is made on, with Drive's notes to go back to. */
        editLevel: (name: string) => {
            const drive = catalogState.current().sourceCharts.get(name)
            return { name, driveNotesHash: drive && !drive.unbuildable ? (drive.notesHash ?? null) : null }
        },
    }
}

export type Admin = ReturnType<typeof createAdmin>
