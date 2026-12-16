// Sessions and players in Postgres: a restart no longer signs everyone out. The table keeps the SHA-256 of
// each token, never the token.
import { createHash } from 'node:crypto'

import type { ServiceUserProfile } from '@sonolus/core'

import { SESSION_LIFETIME_MS, type SessionStore, type SessionUser, newSessionToken } from '../admin/sessions.js'
import type { Database } from './database.js'
import { bannedSql } from './players.js'

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex')

export class DbSessions implements SessionStore {
    constructor(
        private db: Database,
        private now: () => number = Date.now,
    ) {}

    /** Stores or refreshes the player (handle and name change), and issues a session. Expired sessions go. */
    async create(profile: ServiceUserProfile) {
        const session = newSessionToken()
        const expiration = this.now() + SESSION_LIFETIME_MS
        const at = new Date(this.now()).toISOString()
        await this.db.transaction(async (tx) => {
            await tx.query(
                `insert into players (id, handle, name, first_seen, last_seen) values ($1, $2, $3, $4, $4)
                 on conflict (id) do update set handle = excluded.handle, name = excluded.name, last_seen = excluded.last_seen`,
                [profile.id, profile.handle, profile.name, at],
            )
            await tx.query('insert into sessions (token_hash, player_id, expires_at) values ($1, $2, $3)', [
                hashOf(session),
                profile.id,
                new Date(expiration).toISOString(),
            ])
            await tx.query('delete from sessions where expires_at <= $1', [at])
        })
        return { session, expiration }
    }

    /** The session's player; none for a banned one (a ban ends their sessions, and sign-in refuses them). */
    async user(session: string | undefined): Promise<SessionUser | undefined> {
        if (!session) return undefined
        const rows = await this.db.query<
            Omit<SessionUser, 'firstSeen' | 'lastReadPostAt'> & { first_seen: Date | string; last_read_post_at: Date | string | null }
        >(
            `select p.id, p.handle, p.name, p.roles, p.first_seen, p.last_read_post_at from sessions s join players p on p.id = s.player_id
             where s.token_hash = $1 and s.expires_at > $2 and not ${bannedSql('p', '$2')}`,
            [hashOf(session), new Date(this.now()).toISOString()],
        )
        const r = rows[0]
        if (!r) return undefined
        const { first_seen, last_read_post_at, ...user } = r
        return {
            ...user,
            firstSeen: new Date(first_seen),
            ...(last_read_post_at === null ? {} : { lastReadPostAt: new Date(last_read_post_at) }),
        }
    }
}
