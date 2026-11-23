-- The catalog's overlay: built files, songs and levels. catalog.json stays the catalog; these hold what the database
-- adds to it (file keys, admins' overrides, visibility).

-- Every built file: built from Drive, uploaded by an admin, derived from an upload, or a player's replay file. A row
-- exists only once the file is built.
create table resources (
    -- Drive and derived: the SHA-1 of the build's inputs. Upload: the SHA-1 of the original file. Replay: the SHA-1
    -- of the file, so identical files share a row.
    key text primary key,
    -- <type>_<item>, stored and served at <type>/<item>/<key>.
    kind text not null check (kind in ('level_data', 'level_bgm', 'level_preview', 'level_cover', 'replay_data', 'replay_configuration')),
    source text not null check (source in ('drive', 'upload', 'derived', 'replay')),
    size int not null,
    -- The SHA-1 of the built file, the hash Sonolus items carry. Not unique: two keys can build the same bytes.
    sha1 text not null,
    -- The file's object in the bucket, redirected to. Null: served from the server's own store.
    resc_object text,
    -- Upload: the admin. Replay: the player who first uploaded it. Its foreign key comes with players.
    created_by text,
    -- Set by the deletion scan while nothing refers to the file, which is deleted 7 days on.
    unreferenced_since timestamptz,
    created_at timestamptz not null default now()
);
-- A submitted play names its level data by hash.
create index resources_sha1 on resources (sha1);

-- Songs: the files their levels share, and the admin's switch. Ingest writes the *_key columns, admins the rest.
create table songs (
    song_key text primary key,
    folder_id text not null,
    -- Built on first request, so no foreign key. Null cover: the folder has none (zetaraku's is used). Null
    -- preview: no demo seek.
    bgm_key text,
    cover_key text,
    preview_key text,
    bgm_key_override text references resources (key),
    cover_key_override text references resources (key),
    -- An uploaded preview, or one cut from the bgm override (source 'derived').
    preview_key_override text references resources (key),
    hidden boolean not null default false,
    updated_at timestamptz not null default now()
);

-- Levels. A name is assigned once and never re-derived.
create table levels (
    name text primary key,
    song_key text not null references songs (song_key),
    slot int not null,
    inote int not null,
    -- Stored at ingest. Null when unbuildable, or until an ingest has stored it.
    data_key text references resources (key),
    data_key_override text references resources (key),
    -- The converter's reason. Null when it builds.
    unbuildable text,
    first_seen timestamptz not null default now(),
    last_seen timestamptz not null default now()
);
create index levels_song on levels (song_key);

-- No policies: Supabase's REST API can read or write none of this. The server connects as the owner.
alter table resources enable row level security;
alter table songs enable row level security;
alter table levels enable row level security;
