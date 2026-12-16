// songs and levels, the catalog's overlay, written by ingest and at catalog load; and settling boards.
import type { Catalog } from '../catalog/schema.js'
import { SCORE_RULES_VERSION } from 'sonolus-minimai-engine'
import { backgroundKey, bgmKey, coverKey, dataKey, previewKey } from '../files/keys.js'
import type { Database, Queryable } from './database.js'

/** The levels whose open board settling archived, and those whose archived board it reopened. */
export type BoardChanges = { archived: string[]; reopened: string[] }

/**
 * Records the catalog's songs and levels, then settles their boards, in one transaction. Only Drive's side is
 * written, never an override or `hidden`. A level's `data_key` is set once its data is stored (it has a `resources`
 * row); until then it is null, and the server falls back to the key computed from the catalog.
 */
export const recordLevels = async (
    db: Database,
    catalog: Catalog,
    rules = catalog.scoreRules ?? SCORE_RULES_VERSION,
): Promise<BoardChanges> =>
    db.transaction(async (tx) => {
        const songs = catalog.songs.map((s) => ({
            song_key: s.songKey,
            folder_id: s.folderId,
            zetaraku_id: s.zetarakuId,
            title: s.title,
            added_at: s.addedAt,
            bgm_key: bgmKey(s),
            cover_key: coverKey(s) ?? null,
            preview_key: previewKey(s) ?? null,
            background_key: backgroundKey(s) ?? null,
        }))
        await tx.query(
            `insert into songs (song_key, folder_id, zetaraku_id, title, added_at, bgm_key, cover_key, preview_key, background_key)
             select x.song_key, x.folder_id, x.zetaraku_id, x.title, x.added_at, x.bgm_key, x.cover_key, x.preview_key, x.background_key
             from jsonb_to_recordset($1::jsonb)
                 as x (song_key text, folder_id text, zetaraku_id text, title text, added_at timestamptz, bgm_key text, cover_key text,
                     preview_key text, background_key text)
             on conflict (song_key) do update set folder_id = excluded.folder_id, zetaraku_id = excluded.zetaraku_id,
                 title = excluded.title, added_at = coalesce(songs.added_at, excluded.added_at), bgm_key = excluded.bgm_key,
                 cover_key = excluded.cover_key, preview_key = excluded.preview_key, background_key = excluded.background_key,
                 updated_at = now()
             where (songs.folder_id, songs.zetaraku_id, songs.title, songs.bgm_key, songs.cover_key, songs.preview_key, songs.background_key)
                 is distinct from (excluded.folder_id, excluded.zetaraku_id, excluded.title, excluded.bgm_key, excluded.cover_key,
                     excluded.preview_key, excluded.background_key)
                 or songs.added_at is null`,
            [JSON.stringify(songs)],
        )
        const levels = catalog.songs.flatMap((s) =>
            s.charts.map((c) => ({
                name: c.name,
                song_key: s.songKey,
                slot: c.slot,
                inote: c.inote,
                data_key: c.unbuildable ? null : dataKey(s, c),
                unbuildable: c.unbuildable ?? null,
            })),
        )
        await tx.query(
            `insert into levels (name, song_key, slot, inote, data_key, unbuildable)
             select x.name, x.song_key, x.slot, x.inote, r.key, x.unbuildable
             from jsonb_to_recordset($1::jsonb) as x (name text, song_key text, slot int, inote int, data_key text, unbuildable text)
             left join resources r on r.key = x.data_key
             on conflict (name) do update set song_key = excluded.song_key, slot = excluded.slot, inote = excluded.inote,
                 data_key = excluded.data_key, unbuildable = excluded.unbuildable, last_seen = now()`,
            [JSON.stringify(levels)],
        )
        // A level's notes as Drive serves them: none when it does not build. A chart from before notes hashes is left
        // out, so its board is not archived for want of one.
        const effective = catalog.songs.flatMap((s) =>
            s.charts.flatMap((c): { name: string; notes_hash: string | null }[] =>
                c.unbuildable ? [{ name: c.name, notes_hash: null }] : c.notesHash ? [{ name: c.name, notes_hash: c.notesHash }] : [],
            ),
        )
        return settleBoards(tx, effective, rules)
    })

/** A song as the database knows it: enough to give it back its key and added date at ingest. */
export type KnownSong = { songKey: string; folderId: string; zetarakuId: string; title: string; addedAt: string }

/** Every song recorded with its identity. */
export const knownSongs = async (db: Queryable): Promise<KnownSong[]> => {
    const rows = await db.query<{ song_key: string; folder_id: string; zetaraku_id: string; title: string; added_at: Date }>(
        `select s.song_key, s.folder_id, s.zetaraku_id, s.title,
             coalesce(s.added_at, (select min(l.first_seen) from levels l where l.song_key = s.song_key), s.updated_at) as added_at
         from songs s where s.zetaraku_id is not null
         order by s.updated_at desc`,
    )
    return rows.map((r) => ({
        songKey: r.song_key,
        folderId: r.folder_id,
        zetarakuId: r.zetaraku_id,
        title: r.title,
        addedAt: new Date(r.added_at).toISOString(),
    }))
}

/** How many recorded songs with levels have no identity, so ingest can't give them back their keys. */
export const songsWithoutIdentity = async (db: Queryable): Promise<number> =>
    (await db.query('select 1 from songs s where s.zetaraku_id is null and exists (select 1 from levels l where l.song_key = s.song_key)'))
        .length

/**
 * Settles the boards of levels whose served notes may have changed. Never creates a board: the first play uploaded
 * to a level does. An open board on other notes or rules is archived; when no board is open, the latest archived one
 * with these notes and rules is reopened, so its scores show again, unless an admin archived it. A level with overridden level data is left alone
 * (ingest's notes are Drive's), unless `overridden` says the notes given are the override's.
 */
export const settleBoards = async (
    tx: Queryable,
    levels: { name: string; notes_hash: string | null }[],
    rules: string,
    { overridden = false } = {},
): Promise<BoardChanges> => {
    // The upload that creates a board takes the same lock, so neither sees the other half done.
    await tx.query('lock table leaderboards in share row exclusive mode')
    const given = `jsonb_to_recordset($1::jsonb) as x (name text, notes_hash text) join levels l on l.name = x.name${overridden ? '' : ' and l.data_key_override is null'}`
    const archived = await tx.query<{ level_name: string }>(
        `update leaderboards b set archived = true, archived_at = now() from ${given}
         where b.level_name = x.name and not b.archived and (b.notes_hash is distinct from x.notes_hash or b.score_rules <> $2)
         returning b.level_name`,
        [JSON.stringify(levels), rules],
    )
    const reopened = await tx.query<{ level_name: string }>(
        `update leaderboards b set archived = false, archived_at = null from ${given}
         where b.level_name = x.name and b.archived and b.notes_hash = x.notes_hash and b.score_rules = $2 and b.archived_by is null
           and b.epoch = (select max(e.epoch) from leaderboards e where e.level_name = b.level_name and e.notes_hash = b.notes_hash and e.score_rules = b.score_rules)
           and not exists (select 1 from leaderboards o where o.level_name = b.level_name and not o.archived)
         returning b.level_name`,
        [JSON.stringify(levels), rules],
    )
    return { archived: archived.map((r) => r.level_name), reopened: reopened.map((r) => r.level_name) }
}

export type BoardRow = { id: number; notesHash: string; scoreRules: string; archived: boolean; archivedAt?: Date }

/** A level's boards, oldest first. */
/** The songs an admin hid. */
export const hiddenSongs = async (db: Queryable) =>
    new Set((await db.query<{ song_key: string }>('select song_key from songs where hidden')).map((r) => r.song_key))

/** Hides or shows a song (every level of it). False when the song has no row. */
export const setSongHidden = async (db: Queryable, songKey: string, hidden: boolean) =>
    (await db.query('update songs set hidden = $2, updated_at = now() where song_key = $1 returning 1', [songKey, hidden])).length > 0

export const boardsOf = async (db: Queryable, levelName: string): Promise<BoardRow[]> =>
    (
        await db.query<{
            id: string | number
            notes_hash: string
            score_rules: string
            archived: boolean
            archived_at: Date | string | null
        }>('select id, notes_hash, score_rules, archived, archived_at from leaderboards where level_name = $1 order by id', [levelName])
    ).map((r) => ({
        id: Number(r.id),
        notesHash: r.notes_hash,
        scoreRules: r.score_rules,
        archived: r.archived,
        ...(r.archived_at === null ? {} : { archivedAt: new Date(r.archived_at) }),
    }))

/** A level's open board, or undefined while it has none. */
export const openBoard = async (db: Queryable, levelName: string) => (await boardsOf(db, levelName)).find((b) => !b.archived)
