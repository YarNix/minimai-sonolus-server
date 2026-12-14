-- Announcements admins write and every player reads.
create table posts (
    id bigint generated always as identity primary key,
    title text not null,
    body text not null default '',
    author_id text references players (id),
    -- What unread is measured against; Mark as new sets it again.
    published_at timestamptz not null default now(),
    updated_at timestamptz not null default now(),
    -- Null: not pinned.
    pinned_at timestamptz
);
create index posts_published on posts (published_at desc);
alter table posts enable row level security;

-- The published_at of the latest post the player has read; null until they read one.
alter table players add column last_read_post_at timestamptz;
