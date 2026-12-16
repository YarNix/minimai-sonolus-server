// Each request looks its session up once: the handlers, the permission checks and the posts and users screens all
// ask for the signed-in player, and each ask was a database query. A request's answers are kept for that request
// only, so a ban or a role change still takes effect at the next one.
import { AsyncLocalStorage } from 'node:async_hooks'

import type { RequestHandler } from 'express'

import type { SessionStore, SessionUser } from '../admin/sessions.js'

type Lookups = Map<SessionStore, Map<string, Promise<SessionUser | undefined>>>

const requests = new AsyncLocalStorage<Lookups>()

/** Middleware: gives the request its own lookups. Installed before every route. */
export const sessionsPerRequest: RequestHandler = (_req, _res, next) => requests.run(new Map(), next)

const wrapped = new WeakMap<SessionStore, SessionStore>()

/**
 * The store, its `user` answered once per session within a request (outside one, every call asks the store). The same
 * store always gets the same wrapper, so two dependencies holding it share the answers.
 */
export const oncePerRequest = (store: SessionStore): SessionStore => {
    const known = wrapped.get(store)
    if (known) return known
    const wrapper: SessionStore = {
        create: (profile) => store.create(profile),
        user: (session) => {
            const lookups = requests.getStore()
            if (!lookups || !session) return store.user(session)
            let users = lookups.get(store)
            if (!users) lookups.set(store, (users = new Map()))
            let user = users.get(session)
            if (!user) users.set(session, (user = store.user(session)))
            return user
        },
    }
    wrapped.set(store, wrapper)
    return wrapper
}
