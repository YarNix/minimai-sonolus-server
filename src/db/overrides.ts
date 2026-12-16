// Admins' files in place of Drive's: a song's music, cover and preview overrides (`songs.*_key_override`), and the
// background made from a cover upload. Each names a `resources` row: an upload (`source = 'upload'`), or a file made
// from one (`source = 'derived'`): a preview cut from the music, a background made from the cover.
import type { NoteCounts } from '../catalog/schema.js'
import { readLevelData } from '../files/uploads.js'
import type { Queryable } from './database.js'

/** The files a song serves in place of Drive's; a field left out serves Drive's. */
export type SongOverrides = { bgm?: string; cover?: string; preview?: string; previewDerived?: boolean; background?: string }

/** The slots an admin uploads to, by their file kind. */
export const OVERRIDE_KINDS = { bgm: 'level_bgm', cover: 'level_cover', preview: 'level_preview' } as const
export type OverrideField = keyof typeof OVERRIDE_KINDS
/** Every override column: the uploaded slots, and the background made from a cover upload. */
export type OverrideColumn = OverrideField | 'background'
const COLUMNS: readonly OverrideColumn[] = ['bgm', 'cover', 'preview', 'background']

/** Every song with an override, and what it overrides. */
export const loadOverrides = async (db: Queryable) => {
    const rows = await db.query<{
        song_key: string
        bgm: string | null
        cover: string | null
        preview: string | null
        preview_source: string | null
        background: string | null
    }>(
        `select s.song_key, s.bgm_key_override as bgm, s.cover_key_override as cover, s.preview_key_override as preview, p.source as preview_source,
                s.background_key_override as background
           from songs s left join resources p on p.key = s.preview_key_override
          where s.bgm_key_override is not null or s.cover_key_override is not null or s.preview_key_override is not null
             or s.background_key_override is not null`,
    )
    return new Map(
        rows.map((r) => [
            r.song_key,
            {
                ...(r.bgm ? { bgm: r.bgm } : {}),
                ...(r.cover ? { cover: r.cover } : {}),
                ...(r.preview ? { preview: r.preview, previewDerived: r.preview_source === 'derived' } : {}),
                ...(r.background ? { background: r.background } : {}),
            } satisfies SongOverrides,
        ]),
    )
}

/** A level's data in place of Drive's (`levels.data_key_override`), and what it has the player do. */
export type LevelOverride = { dataKey: string; notesHash: string; notes: NoteCounts }

/**
 * Every level with overridden data, each read (`read`, the stored file) for its notes. One whose file can't be read
 * or isn't level data is left out and reported (`skipped`): it is served as Drive's until fixed.
 */
export const loadLevelOverrides = async (
    db: Queryable,
    read: (dataKey: string) => Promise<Buffer | undefined>,
    skipped?: (line: string) => void,
) => {
    const rows = await db.query<{ name: string; key: string }>(
        'select name, data_key_override as key from levels where data_key_override is not null',
    )
    const map = new Map<string, LevelOverride>()
    for (const { name, key } of rows) {
        const body = await read(key)
        if (!body) {
            skipped?.(`${name}: level data ${key} is not stored`)
            continue
        }
        try {
            map.set(name, { dataKey: key, ...readLevelData(body) })
        } catch (error) {
            skipped?.(`${name}: level data ${key}: ${error instanceof Error ? error.message : String(error)}`)
        }
    }
    return map
}

/** Sets or clears (null) a level's data override. False when the level has no row. */
export const setLevelOverride = async (db: Queryable, levelName: string, dataKey: string | null) =>
    (await db.query('update levels set data_key_override = $2 where name = $1 returning 1', [levelName, dataKey])).length > 0

/** Sets or clears (null) a song's overrides; a field left out stays. False when the song has no row. */
export const setOverrides = async (db: Queryable, songKey: string, changes: Partial<Record<OverrideColumn, string | null>>) => {
    const fields = COLUMNS.filter((f) => changes[f] !== undefined)
    if (fields.length === 0) return true
    const sets = fields.map((f, i) => `${f}_key_override = $${i + 2}`).join(', ')
    const rows = await db.query(`update songs set ${sets}, updated_at = now() where song_key = $1 returning 1`, [
        songKey,
        ...fields.map((f) => changes[f]),
    ])
    return rows.length > 0
}
