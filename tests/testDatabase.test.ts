import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { loadMigrations } from '../src/db/migrations.js'
import { migratedDatabase, snapshotKey } from './support.js'

describe("the tests' migrated database", () => {
    it('comes migrated and empty, and each one apart from the others', async () => {
        const [a, b] = [await migratedDatabase(), await migratedDatabase()]
        try {
            const applied = await a.query<{ version: string }>('select version from supabase_migrations.schema_migrations order by version')
            assert.deepEqual(
                applied.map((r) => r.version),
                (await loadMigrations()).map((m) => m.version),
            )
            assert.deepEqual(await a.query('select id from players'), [])
            await a.query(`insert into players (id, handle, name) values ('p', 'p', 'P')`)
            assert.deepEqual(await b.query('select id from players'), [], 'a write to one is not in another')
        } finally {
            await a.close()
            await b.close()
        }
    })
    it('is rebuilt when the migrations, the runner that applies them or PGlite change', () => {
        const base = { migrations: [{ version: '1', sql: 'create table a ()' }], runner: 'runner v1', pglite: '0.5.17' }
        const key = snapshotKey(base)
        assert.notEqual(snapshotKey({ ...base, migrations: [{ version: '1', sql: 'create table b ()' }] }), key)
        assert.notEqual(snapshotKey({ ...base, runner: 'runner v2' }), key)
        assert.notEqual(snapshotKey({ ...base, pglite: '0.5.18' }), key)
        assert.equal(snapshotKey({ ...base }), key)
    })
})
