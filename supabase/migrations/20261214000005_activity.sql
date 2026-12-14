-- What admins, moderators and the server did, for admins and moderators to read in the app.
create table activity (
    id bigint generated always as identity primary key,
    at timestamptz not null default now(),
    -- Who: a player with a role (actor_id), or the server itself (startup, a check), a schedule, or a script.
    actor_kind text not null check (actor_kind in ('admin', 'server', 'schedule', 'script')),
    actor_id text references players (id),
    -- What, from a fixed list in src/admin/activity.ts, and what it was done to: a song key, level, player, replay, post.
    kind text not null,
    target text,
    title text not null,
    summary text,
    -- The reason given, counts, a run's log lines.
    detail jsonb not null default '{}',
    ok boolean,
    -- Null while it runs (a maintenance run, its row updated as it goes).
    finished_at timestamptz
);
create index activity_at on activity (at desc);
create index activity_kind on activity (kind, at desc);
alter table activity enable row level security;
