// The home screen (server info and its buttons), the posts with the server's own (status, catalog), and sign-in.

import {
    ADMIN_POST,
    adminPost,
    catalogLines,
    describeCleanup,
    describeJobs,
    describeMaintenance,
    maintenanceLog,
    rollbackForm,
} from '../admin/sonolus.js'
import type { MaintenanceJob } from '../admin/maintenance.js'
import type { SessionUser } from '../admin/sessions.js'
import { activeBan } from '../db/players.js'
import { STATUS_POST, type Status, healthName, statusLines } from '../admin/status.js'
import { serverThumbnail } from './engine.js'
import { type PostGroup, installPosts } from './posts.js'
import { banMessage, reasonOf } from './users.js'
import type { AppDeps } from './appDeps.js'
import type { Admin } from './parts/admin.js'
import type { Auth } from './parts/auth.js'
import type { Database } from '../db/database.js'
import { createActivitySections } from './activitySections.js'
import { localized } from './text.js'
import type { CatalogState } from './parts/catalog.js'
import type { Items } from './parts/items.js'
import type { SonolusApp } from './parts/sonolus.js'

/** What this screen uses. */
export type HomeParts = {
    sonolus: SonolusApp
    auth: Auth
    adminTools: Admin
    catalogState: CatalogState
    items: Items
    db?: Database
    deps: Pick<AppDeps, 'posts' | 'results' | 'status'>
}

export const installHome = (parts: HomeParts) => {
    const { sonolus, auth, adminTools, db, deps } = parts
    const { sessions, may } = auth
    const { admin, record } = adminTools
    /** The status post: the report as its description, its health as its tag; Check now for `status.run`. */
    const statusPost = (status: Status) => ({
        name: STATUS_POST,
        allowed: (user: SessionUser) => may(user, 'status.read'),
        item: () => {
            const r = status.current()
            return {
                name: STATUS_POST,
                version: 1 as const,
                title: '#STATUS',
                time: r?.checkedAt ?? Date.now(),
                author: '#SERVER',
                // The health as a tag, flagged when it isn't OK, like the log's Failed tag.
                tags: r
                    ? [
                          {
                              title: localized({ en: healthName(r.state) }),
                              ...(r.state === 'down'
                                  ? { icon: 'xMark' as const }
                                  : r.state === 'warning'
                                    ? { icon: 'warning' as const }
                                    : {}),
                          },
                      ]
                    : [],
            }
        },
        details: async (user: SessionUser) => ({
            description: statusLines(await status.report()).join('\n'),
            actions: may(user, 'status.run') ? { refresh: true } : {},
        }),
        submit: async (user: SessionUser, value: { type: string }) => {
            if (!may(user, 'status.run')) return 404
            if (value.type !== 'refresh') return 400
            await status.report({ force: true })
            return undefined
        },
    })

    /** Whether a catalog is staged, as the server post last found: its tag. */
    let stagedNow = false

    // Posts: announcements for everyone (with a database); the server and status posts open from their own buttons.
    const postsScreen = installPosts(sonolus.post as unknown as PostGroup, {
        ...(db ? { db } : {}),
        ...(sessions ? { sessions } : {}),
        may,
        posts: deps.posts ?? [],
        banner: sonolus.banner,
        thumbnail: serverThumbnail(sonolus),
        record,
        sectionsFor: createActivitySections({ catalogState: parts.catalogState, items: parts.items, ...(db ? { db } : {}), may }),
        ...(admin
            ? {
                  log: admin.log,
                  specials: [
                      ...(deps.status ? [statusPost(deps.status)] : []),
                      {
                          name: ADMIN_POST,
                          item: () => adminPost(admin.maintenance, Date.now(), stagedNow),
                          allowed: (user: SessionUser) => may(user, 'catalog'),
                          details: async () => {
                              const [staged, applied] = admin.catalog
                                  ? await Promise.all([admin.catalog.staged(), admin.catalog.applied()])
                                  : [undefined, []]
                              stagedNow = staged !== undefined
                              // Blocks parted by a blank line: the queue, maintenance, the catalog, cleanup, then the last log lines.
                              const maintenance = admin.maintenance.status()
                              const blocks = [
                                  admin.jobs ? describeJobs(admin.jobs.status()) : [],
                                  describeMaintenance(maintenance),
                                  ...(admin.catalog ? catalogLines(staged, applied) : []),
                                  admin.cleanup ? describeCleanup(admin.cleanup.status()) : [],
                                  maintenanceLog(maintenance),
                              ]
                              return {
                                  description: blocks
                                      .filter((block) => block.length > 0)
                                      .map((block) => block.join('\n'))
                                      .join('\n\n'),
                                  actions: {
                                      run: true,
                                      ...(admin.cleanup ? { cleanup: true } : {}),
                                      ...(staged ? { applyStaged: true, discardStaged: true } : {}),
                                      ...(applied.length ? { rollback: rollbackForm(applied) } : {}),
                                      reload: true,
                                  },
                              }
                          },
                          submit: async (user: SessionUser, value: { type: string; options: Record<string, unknown> }) => {
                              const start = (job: MaintenanceJob) =>
                                  admin.maintenance.start(`admin ${user.handle}`, user, job) ? undefined : 400
                              if (value.type === 'run')
                                  return start(value.options.mode === 'apply' ? { kind: 'update', apply: 'always' } : { kind: 'build' })
                              if (value.type === 'cleanup') return admin.cleanup?.start(`admin ${user.handle}`, user) ? undefined : 400
                              if (value.type === 'applyStaged') return start({ kind: 'applyStaged' })
                              if (value.type === 'rollback') {
                                  const runId = typeof value.options.runId === 'string' ? value.options.runId : ''
                                  return runId ? start({ kind: 'rollback', runId }) : 400
                              }
                              if (value.type === 'discardStaged') {
                                  if (!admin.catalog || !(await admin.catalog.staged())) return 400
                                  await admin.catalog.discard()
                                  stagedNow = false
                                  const reason = reasonOf(value.options.reason)
                                  const line = `${user.name}#${user.handle} discarded the staged catalog${reason ? `: ${reason}` : ''}`
                                  admin.log?.(line)
                                  record({ actor: user, kind: 'catalog.discard', title: line, ...(reason ? { detail: { reason } } : {}) })
                                  return undefined
                              }
                              if (
                                  value.type !== 'reload' ||
                                  !(await admin.reloadCatalog().then(
                                      () => true,
                                      () => false,
                                  ))
                              )
                                  return 400
                              return undefined
                          },
                      },
                  ],
              }
            : {}),
    })

    const packTypes = (['skin', 'background', 'effect', 'particle', 'engine'] as const).filter((type) => sonolus[type].items.length > 0)
    /** The #SERVER button, badged while a catalog waits for review (the app refreshes badges when home reloads). */
    const serverButton = async () => {
        const staged = admin?.catalog ? (await admin.catalog.staged()) !== undefined : false
        return {
            type: 'post' as const,
            title: '#SERVER',
            icon: 'customServer' as const,
            itemName: ADMIN_POST,
            ...(staged ? { badgeCount: 1 } : {}),
        }
    }
    sonolus.serverInfoHandler = async ({ session }) => {
        const user = session && sessions ? await sessions.user(session) : undefined
        return {
            title: sonolus.title,
            description: sonolus.description,
            buttons: [
                ...(sessions ? [{ type: 'authentication' as const }] : []),
                ...[postsScreen.button(user)].filter((b) => b !== undefined),
                { type: 'playlist' },
                { type: 'level' },
                { type: 'replay' },
                ...packTypes.map((type) => ({ type })),
                ...(deps.results ? [{ type: 'user' as const, title: '#USER', icon: 'player' as const }] : []),
                ...(admin && may(user, 'catalog') ? [await serverButton()] : []),
                ...(deps.status && may(user, 'status.read')
                    ? [{ type: 'post' as const, title: '#STATUS', icon: 'heart' as const, itemName: STATUS_POST }]
                    : []),
                ...[postsScreen.logButton(user)].filter((b) => b !== undefined),
                { type: 'configuration' },
            ],
            configuration: { options: sonolus.configuration.options },
            banner: sonolus.banner,
        }
    }

    // Sign-in; a banned player is refused, told why and until when.
    if (sessions)
        sonolus.authenticateHandler = async ({ userProfile }) => {
            const ban = db && (await activeBan(db, userProfile.id))
            return ban ? [401, banMessage(ban)] : sessions.create(userProfile)
        }
}
