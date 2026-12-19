// Sign-in and permissions: who a request is, and what they may do. Roles alone decide (a player's roles, and `admin`
// for those `admin.userIds` names); the screens never look at admin tooling to know who may see what.
import { mayReadKind } from '../../admin/activity.js'
import { type Permission, can, rolesOf } from '../../admin/permissions.js'
import type { SessionStore, SessionUser } from '../../admin/sessions.js'
import type { Database } from '../../db/database.js'
import { bestsOnCurrentBoards } from '../../db/results.js'
import type { Bests } from '../levelItem.js'
import { oncePerRequest } from '../requestSessions.js'

export type AuthDeps = {
    /** Sonolus sign-in. */
    sessions?: SessionStore
    /** The admin tools' sessions: sign-in through them when `sessions` isn't given (a server without a database). */
    adminSessions?: SessionStore
    /** Sonolus user ids that count as `admin` on top of their roles (`admin.userIds`). */
    adminIds: ReadonlySet<string>
    /** For the signed-in player's bests (none without one). */
    db?: Database
}

export const createAuth = (deps: AuthDeps) => {
    const store = deps.sessions ?? deps.adminSessions
    /** Answers `user` once per session within a request (see requestSessions.ts); none: no sign-in. */
    const sessions = store && oncePerRequest(store)
    const userOf = async (session: string | undefined) => (session && sessions ? sessions.user(session) : undefined)
    /** Whether a signed-in player may do this; nobody signed out may. */
    const may = (user: SessionUser | undefined, permission: Permission) => !!user && can(rolesOf(user, deps.adminIds), permission)
    return {
        sessions,
        may,
        /** The signed-in player's bests, for the tag in front of each level they have played (none signed out). */
        bestsFor: async (session: string | undefined): Promise<Bests | undefined> => {
            const user = deps.db && (await userOf(session))
            return user ? bestsOnCurrentBoards(deps.db!, user.id) : undefined
        },
        /** Whether a request is an admin's: they also get the levels' Hide, Show and Edit. */
        isAdminRequest: async (session: string | undefined) => may(await userOf(session), 'songs.edit'),
        /** Whether the viewer may use the #MISCELLANEOUS and Hidden searches and open what they list (to look, not act). */
        seesProblems: async (session: string | undefined) => may(await userOf(session), 'songs.problem.search'),
        /** Whether the viewer may read an activity row of this kind, as the log decides. */
        readsActivityKind: async (session: string | undefined, kind: string) => {
            const user = await userOf(session)
            return mayReadKind({ all: may(user, 'activity.all'), moderation: may(user, 'activity.moderation') }, kind)
        },
    }
}

export type Auth = ReturnType<typeof createAuth>
