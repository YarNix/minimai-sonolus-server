// Sonolus sign-in sessions: in Postgres when there is a database (src/db/sessions.ts), else in memory, where a
// restart signs everyone out (the app then shows them signed out).
import { randomBytes } from 'node:crypto'

import type { ServiceUserProfile } from '@sonolus/core'

import type { Role } from './permissions.js'

/**
 * A signed-in player. `roles` are read with each lookup, so a role given or taken away counts at once; so is where
 * they are in the posts (their first sign-in, the latest post read), which a store without a database doesn't keep.
 */
export type SessionUser = { id: string; handle: string; name: string; roles: readonly Role[]; firstSeen?: Date; lastReadPostAt?: Date }

/** How long a sign-in lasts: a day from signing in, not renewed by use. The app asks to sign in again after it. */
export const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000

export type SessionStore = {
    create: (profile: ServiceUserProfile) => Promise<{ session: string; expiration: number }>
    user: (session: string | undefined) => Promise<SessionUser | undefined>
}

export const newSessionToken = () => randomBytes(32).toString('hex')

export class MemorySessions implements SessionStore {
    private sessions = new Map<string, { user: SessionUser; expiration: number }>()

    constructor(private now: () => number = Date.now) {}

    async create(profile: ServiceUserProfile) {
        const session = newSessionToken()
        const expiration = this.now() + SESSION_LIFETIME_MS
        this.sessions.set(session, { user: { id: profile.id, handle: profile.handle, name: profile.name, roles: [] }, expiration })
        return { session, expiration }
    }

    async user(session: string | undefined) {
        if (!session) return undefined
        const entry = this.sessions.get(session)
        if (!entry) return undefined
        if (entry.expiration <= this.now()) {
            this.sessions.delete(session)
            return undefined
        }
        return entry.user
    }
}
