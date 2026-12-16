import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ServiceUserProfile } from '@sonolus/core'

import { MemorySessions, type SessionStore, type SessionUser } from '../src/admin/sessions.js'
import { createAuth } from '../src/sonolus/parts/auth.js'

const user = (id: string, roles: SessionUser['roles']): SessionUser => ({
    id: id.repeat(64),
    handle: id,
    name: id,
    roles,
    firstSeen: new Date(0),
})

/** Sessions named after their players, each with set roles (MemorySessions only ever stores no roles). */
const USERS: Record<string, SessionUser> = { admin: user('a', ['admin']), mod: user('m', ['moderator']), player: user('p', []) }
/** An admin's, a moderator's and a player's sessions, then none. */
const SESSIONS = ['admin', 'mod', 'player', undefined]
const stub: SessionStore = {
    create: async () => ({ session: 'new', expiration: 0 }),
    user: async (session) => (session ? USERS[session] : undefined),
}

describe('Auth', () => {
    it('answers who may do what from roles alone, with no database', async () => {
        const auth = createAuth({ sessions: stub, adminIds: new Set() })
        const answers = (check: (session: string | undefined) => Promise<boolean>) => Promise.all(SESSIONS.map(check))
        assert.deepEqual(await answers(auth.isAdminRequest), [true, false, false, false])
        assert.deepEqual(await answers(auth.seesProblems), [true, true, false, false])
        assert.equal(auth.may(USERS.mod, 'players.ban'), true)
        assert.equal(auth.may(USERS.player, 'players.ban'), false)
        assert.equal(auth.may(undefined, 'players.ban'), false)
        assert.equal(await auth.bestsFor('player'), undefined, 'no bests without a database')
    })
    it('signs an admin in through the admin sessions when no other sessions are given', async () => {
        const adminSessions = new MemorySessions()
        const id = 'b'.repeat(64)
        const { session } = await adminSessions.create({ id, handle: 'b', name: 'b' } as ServiceUserProfile)
        const auth = createAuth({ adminSessions, adminIds: new Set([id]) })
        assert.equal((await auth.sessions?.user(session))?.id, id)
        assert.equal(await auth.isAdminRequest(session), true, 'named in admin.userIds')
    })
})
