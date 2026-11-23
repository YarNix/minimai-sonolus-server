-- Players and their results: sign-in, boards, submitted plays and best scores.

create table players (
    id text primary key,
    handle text not null,
    name text not null,
    first_seen timestamptz not null default now(),
    last_seen timestamptz not null default now()
);

-- token_hash is the SHA-256 of the session token: a leaked table signs nobody in.
create table sessions (
    token_hash text primary key,
    player_id text not null references players (id),
    expires_at timestamptz not null
);
create index sessions_expires_at on sessions (expires_at);

alter table resources add constraint resources_created_by_fkey foreign key (created_by) references players (id);

-- Boards: a level at one set of notes under one version of the scoring rules. Created by the first play uploaded to
-- it. Ingest only archives and reopens them.
create table leaderboards (
    id bigint generated always as identity primary key,
    level_name text not null references levels (name),
    notes_hash text not null,
    score_rules text not null,
    -- The note counts under score_rules, for scoring this board's plays.
    notes jsonb not null,
    archived boolean not null default false,
    created_at timestamptz not null default now(),
    unique (level_name, notes_hash, score_rules)
);
create unique index leaderboards_one_open on leaderboards (level_name) where not archived;

-- A submitted result waiting for its two files. Deleted at upload, or after an hour. No board yet: the upload may
-- be the one that creates it.
create table pending_uploads (
    key text primary key,
    player_id text not null references players (id),
    level_name text not null references levels (name),
    level_data_key text not null references resources (key),
    -- The hashes the app promised. The upload must match them.
    data_hash text not null,
    configuration_hash text not null,
    created_at timestamptz not null default now()
);

-- Every uploaded play. A rejected one is kept only while validation logs instead of enforcing
-- (RESULT_VALIDATION=log), with why.
create table replays (
    id bigint generated always as identity primary key,
    player_id text not null references players (id),
    leaderboard_id bigint not null references leaderboards (id),
    -- The level data it was checked against, needed to check it again and to watch it.
    level_data_key text not null references resources (key),
    data_key text not null references resources (key),
    configuration_key text not null references resources (key),
    accepted boolean not null,
    reason text,
    detail text,
    achievement_units int,
    dx_score int,
    max_combo int,
    grade text,
    judgments jsonb,
    ended_by_challenge boolean,
    created_at timestamptz not null default now()
);
create index replays_player on replays (player_id, created_at desc);
create index replays_recent on replays (created_at desc) where accepted;
create index replays_board on replays (leaderboard_id);
create index replays_level_data on replays (level_data_key);
create index replays_data on replays (data_key);
create index replays_configuration on replays (configuration_key);

-- Each player's best on a board: by achievement (0.0001% units), then DX score.
create table best_scores (
    player_id text not null references players (id),
    leaderboard_id bigint not null references leaderboards (id),
    achievement_units int not null,
    dx_score int not null,
    max_combo int not null,
    grade text not null,
    replay_id bigint references replays (id) on delete set null,
    updated_at timestamptz not null default now(),
    primary key (player_id, leaderboard_id)
);
create index best_scores_board on best_scores (leaderboard_id, achievement_units desc, dx_score desc);

-- Replays that can still be watched: on an open board, so they play back on the level data served now. It runs
-- with the caller's rights (security_invoker), so row level security applies through it.
create view watchable_replays with (security_invoker = true) as
select r.id, r.player_id, p.name as player_name, p.handle as player_handle, b.level_name, r.leaderboard_id,
       r.data_key, d.sha1 as data_hash, r.configuration_key, c.sha1 as configuration_hash,
       r.accepted, r.reason, r.achievement_units, r.dx_score, r.max_combo, r.grade, r.judgments,
       r.ended_by_challenge, r.created_at
  from replays r
  join players p on p.id = r.player_id
  join leaderboards b on b.id = r.leaderboard_id and not b.archived
  join resources d on d.key = r.data_key
  join resources c on c.key = r.configuration_key;

-- No policies: Supabase's REST API can read or write none of this. The server connects as the owner.
alter table players enable row level security;
alter table sessions enable row level security;
alter table leaderboards enable row level security;
alter table pending_uploads enable row level security;
alter table replays enable row level security;
alter table best_scores enable row level security;
