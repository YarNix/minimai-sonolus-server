// Built files (`resources`): their hashes for items, finding level data by hash, and deleting files nothing refers to.
import { type Kind, KINDS, objectName } from '../files/keys.js'
import type { RecordedFile, ResourceEntry } from '../files/route.js'
import type { Database, Queryable } from './database.js'

export type ResourceSource = 'drive' | 'upload' | 'derived' | 'replay'
export type ResourceKind = Kind | 'replay_data' | 'replay_configuration'
export type ResourceRow = { kind: ResourceKind; key: string; size: number; sha1: string }

/** The catalog's built files, for the hash each item carries and the bucket copy a request is redirected to. */
export const loadResources = async (db: Queryable): Promise<ResourceEntry[]> =>
    (
        await db.query<{ kind: string; key: string; size: number; sha1: string; resc_object: string | null }>(
            'select kind, key, size, sha1, resc_object from resources where kind = any($1::text[])',
            [KINDS],
        )
    ).map((r) => ({
        kind: r.kind as Kind,
        key: r.key,
        size: r.size,
        sha1: r.sha1,
        ...(r.resc_object === null ? {} : { bucketObject: r.resc_object }),
    }))

/** Records built files; a file already recorded keeps its row, its size and hash brought up to date. */
export const saveResources = async (db: Queryable, rows: ResourceRow[], source: ResourceSource = 'drive', createdBy?: string) => {
    if (rows.length === 0) return
    await db.query(
        `insert into resources (key, kind, source, size, sha1, created_by)
         select x.key, x.kind, $2, x.size, x.sha1, $3 from jsonb_to_recordset($1::jsonb) as x (key text, kind text, size int, sha1 text)
         on conflict (key) do update set size = excluded.size, sha1 = excluded.sha1
         where (resources.size, resources.sha1) is distinct from (excluded.size, excluded.sha1)`,
        [JSON.stringify(rows), source, createdBy ?? null],
    )
}

export const saveResource = (db: Queryable, entry: RecordedFile) => saveResources(db, [entry])

/** The files of these kinds copied to the bucket, with their bucket objects. */
export const copiedFiles = async (db: Queryable, kinds: readonly string[]) =>
    (
        await db.query<{ kind: string; key: string; resc_object: string }>(
            'select kind, key, resc_object from resources where resc_object is not null and kind = any($1::text[]) order by kind, key',
            [kinds],
        )
    ).map((r) => ({ kind: r.kind, key: r.key, bucketObject: r.resc_object }))

/** Records that a file was copied to the bucket as `object`. False when the file has no row (not recorded yet). */
export const setBucketObject = async (db: Queryable, key: string, object: string) =>
    (await db.query('update resources set resc_object = $2 where key = $1 returning 1', [key, object])).length > 0

/** The level data keys whose built file has this SHA-1 (a play names its level data by hash). */
export const dataKeysBySha1 = async (db: Queryable, sha1: string) =>
    (
        await db.query<{ key: string }>(`select key from resources where kind = 'level_data' and sha1 = $1 order by created_at desc`, [
            sha1,
        ])
    ).map((r) => r.key)

/** Every column that refers to a file; a file none of them names may be deleted. */
const REFERENCED = `select key from (
        select bgm_key as key from songs union select cover_key from songs union select preview_key from songs
        union select background_key from songs union select background_key_override from songs
        union select bgm_key_override from songs union select cover_key_override from songs union select preview_key_override from songs
        union select data_key from levels union select data_key_override from levels
        union select level_data_key from replays union select data_key from replays union select configuration_key from replays
        union select level_data_key from pending_uploads
    ) referenced where key is not null`

/**
 * The deletion scan's first two steps: a file referred to again loses its stamp, and one nothing refers to gets
 * the time it was first found so. Returns how many were newly stamped.
 */
export const stampUnreferenced = async (db: Queryable) => {
    await db.query(`update resources set unreferenced_since = null where unreferenced_since is not null and key in (${REFERENCED})`)
    const stamped = await db.query(
        `update resources set unreferenced_since = now() where unreferenced_since is null and key not in (${REFERENCED}) returning 1`,
    )
    return stamped.length
}

/** The object a file is stored under, which is also where it is served (`/files/<object>`): `<type>/<item>/<key>`. */
export const resourceObject = objectName

/** A deleted file: what its stored objects are named from, and its copy in the bucket, if any. */
export type DeletedFile = { kind: string; key: string; source: string; resc_object: string | null }

/** The object names a file is kept under in the store: the built file, and an upload's original. */
export const objectsOf = (r: { kind: string; key: string; source: string }) => [
    resourceObject(r.kind, r.key),
    ...(r.source === 'upload' ? [`uploads/${r.key}`] : []),
]

/**
 * The scan's last step: deletes the rows of files nothing has referred to for `days` days, still unreferenced, and
 * runs `deleteObjects` on them in the same transaction, so a failure there keeps the rows for the next run.
 */
export const deleteUnreferenced = async (db: Database, days: number, deleteObjects: (rows: DeletedFile[]) => Promise<void>) =>
    db.transaction(async (tx) => {
        const rows = await tx.query<DeletedFile>(
            `delete from resources where unreferenced_since < now() - $1 * interval '1 day' and key not in (${REFERENCED})
             returning kind, key, source, resc_object`,
            [days],
        )
        await deleteObjects(rows)
        return rows.length
    })
