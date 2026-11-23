// The schema, as the SQL files in supabase/migrations/ (<version>_<name>.sql), applied once each in version order.
// Never edit an applied file: add one. The server and the Supabase CLI (`supabase db push`, `db reset`) share the
// CLI's record of applied files, so either can apply them and the other skips them.
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type { Database } from './database.js'

export const MIGRATIONS_DIR = resolve(import.meta.dirname, '../../supabase/migrations')

export type Migration = { version: string; name: string; sql: string }

/** The migration files in version order. */
export const loadMigrations = async (dir = MIGRATIONS_DIR): Promise<Migration[]> => {
    const migrations: Migration[] = []
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
        const match = /^(\d+)_(.+)\.sql$/.exec(file)
        if (!match) throw new Error(`${file}: a migration file is named <version>_<name>.sql`)
        migrations.push({ version: match[1]!, name: match[2]!, sql: await readFile(join(dir, file), 'utf8') })
    }
    return migrations
}

/** The Supabase CLI's record, as the CLI creates it. */
const HISTORY = 'supabase_migrations.schema_migrations'
const CREATE_HISTORY = [
    'create schema if not exists supabase_migrations',
    `create table if not exists ${HISTORY} (version text not null primary key)`,
    `alter table ${HISTORY} add column if not exists statements text[]`,
    `alter table ${HISTORY} add column if not exists name text`,
]

/** Applies the files not yet applied; safe to run from several processes at once. Returns the versions applied. */
export const migrate = async (db: Database, dir = MIGRATIONS_DIR) => {
    const migrations = await loadMigrations(dir)
    return db.transaction(async (tx) => {
        await tx.query('select pg_advisory_xact_lock(727274)')
        for (const statement of CREATE_HISTORY) await tx.query(statement)
        const done = new Set((await tx.query<{ version: string }>(`select version from ${HISTORY}`)).map((r) => r.version))
        const applied: string[] = []
        for (const m of migrations.filter((pending) => !done.has(pending.version))) {
            const statements = splitStatements(m.sql)
            for (const statement of statements) await tx.query(statement)
            await tx.query(`insert into ${HISTORY} (version, name, statements) values ($1, $2, $3)`, [m.version, m.name, statements])
            applied.push(m.version)
        }
        return applied
    })
}

/** One statement at a time, so a migration runs in the transaction through either driver. No `;` inside strings. */
export const splitStatements = (sql: string) =>
    sql
        .replace(/--.*$/gm, '')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean)
