import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { PERMISSIONS, can, rolesOf } from '../src/admin/permissions.js'

const sourceFiles = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
    )

/** What moderators may do: moderation, reading the log's moderation and the status, and finding problem levels. */
const MODERATOR: string[] = ['players.ban', 'replays.moderate', 'activity.moderation', 'status.read', 'songs.problem.search']

describe('permissions', () => {
    it('counts a player named in admin.userIds as admin, on top of their own roles', () => {
        const ids = new Set(['a'.repeat(64)])
        assert.deepEqual(rolesOf({ id: 'a'.repeat(64), roles: ['moderator'] }, ids), ['moderator', 'admin'])
        assert.deepEqual(rolesOf({ id: 'b'.repeat(64), roles: ['moderator'] }, ids), ['moderator'])
    })
    it('gives admins every permission so far, moderators only moderation, and nobody else any', () => {
        for (const permission of Object.keys(PERMISSIONS) as (keyof typeof PERMISSIONS)[]) {
            assert.equal(can(['admin'], permission), true, permission)
            assert.equal(can(['moderator'], permission), MODERATOR.includes(permission), permission)
            assert.equal(can([], permission), false, permission)
        }
    })
    it('gives a player every permission of every role they hold', () => {
        assert.equal(can(['moderator', 'admin'], 'songs.edit'), true)
        assert.equal(can(['moderator', 'admin'], 'catalog'), true)
    })
    it('has every permission asked for by some check outside the map', () => {
        const sources = sourceFiles('src')
            .filter((f) => !f.endsWith(join('admin', 'permissions.ts')))
            .map((f) => readFileSync(f, 'utf8'))
            .join('\n')
        for (const permission of Object.keys(PERMISSIONS)) assert.ok(sources.includes(`'${permission}'`), `nothing asks for ${permission}`)
    })
})
