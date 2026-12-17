// Postgres access: `pg` for a real server (Supabase through its transaction pooler), PGlite (Postgres compiled to
// WebAssembly) in memory for tests or in a folder for local use without a server.
//
// `database.url` in config.json:
//   postgres://user:pass@host:6543/postgres   pg; `?sslmode=disable` for a local server without SSL
//   pglite:memory                             PGlite, gone when the process ends
//   pglite:./data/pg                          PGlite, kept in that folder
import { readFileSync } from 'node:fs'

import type { PGlite } from '@electric-sql/pglite'
import { Pool } from 'pg'

export type Row = Record<string, unknown>

export type Queryable = {
    query: <T extends Row = Row>(text: string, params?: unknown[]) => Promise<T[]>
}

/** A transaction's connection: queries, and several statements without parameters (a migration file). */
export type Transaction = Queryable & {
    exec: (sql: string) => Promise<void>
}

export type Database = Queryable & {
    /** Runs several statements without parameters (migrations). */
    exec: (sql: string) => Promise<void>
    /** Runs `fn` in one transaction: committed when it resolves, rolled back when it throws. */
    transaction: <T>(fn: (tx: Transaction) => Promise<T>) => Promise<T>
    close: () => Promise<void>
}

export type DatabaseOptions = {
    /** A CA certificate file for the server's TLS certificate (Supabase publishes one). */
    caFile?: string
    max?: number
}

export const openDatabase = async (url: string, options: DatabaseOptions = {}): Promise<Database> => {
    if (url.startsWith('pglite:')) return openPglite(url.slice('pglite:'.length))
    const ssl = /[?&]sslmode=disable\b/.test(url) ? false : options.caFile ? { ca: readFileSync(options.caFile, 'utf8') } : undefined
    // Opening a connection takes several round trips (TLS, sign-in), each costly to a database far away: idle ones are
    // kept 5 minutes (pg's default is 10 s), with TCP keep-alives so the network doesn't drop them meanwhile.
    const pool = new Pool({
        connectionString: url,
        max: options.max ?? 5,
        idleTimeoutMillis: 5 * 60_000,
        keepAlive: true,
        keepAliveInitialDelayMillis: 60_000,
        ...(ssl === undefined ? {} : { ssl }),
    })
    // An idle connection the server drops (the pooler does) errors on the pool, which removes it; unhandled, the error
    // would end the process.
    pool.on('error', (error) => console.error(`database: idle connection lost: ${error.message}`))
    const query = async <T extends Row>(text: string, params?: unknown[]) => (await pool.query(text, params)).rows as T[]
    return {
        query,
        exec: async (sql) => void (await pool.query(sql)),
        transaction: async (fn) => {
            const client = await pool.connect()
            try {
                await client.query('begin')
                const result = await fn({
                    query: async <T extends Row>(text: string, params?: unknown[]) => (await client.query(text, params)).rows as T[],
                    // Without parameters, pg sends the text as one simple query, which may hold several statements.
                    exec: async (sql: string) => void (await client.query(sql)),
                })
                await client.query('commit')
                return result
            } catch (error) {
                await client.query('rollback').catch(() => undefined)
                throw error
            } finally {
                client.release()
            }
        },
        close: () => pool.end(),
    }
}

const openPglite = async (where: string): Promise<Database> => {
    const { PGlite } = await import('@electric-sql/pglite')
    return pgliteDatabase(where === 'memory' || where === '' ? new PGlite() : new PGlite(where))
}

/** A PGlite instance as a `Database` (tests load theirs from a migrated snapshot). */
export const pgliteDatabase = (db: PGlite): Database => {
    const query = async <T extends Row>(text: string, params?: unknown[]) => (await db.query<T>(text, params)).rows
    return {
        query,
        exec: async (sql) => void (await db.exec(sql)),
        transaction: (fn) =>
            db.transaction((tx) =>
                fn({
                    query: async <T extends Row>(text: string, params?: unknown[]) => (await tx.query<T>(text, params)).rows,
                    exec: async (sql: string) => void (await tx.exec(sql)),
                }),
            ),
        close: () => db.close(),
    }
}
