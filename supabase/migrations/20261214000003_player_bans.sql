-- A ban: while it lasts, the player can't sign in (so submits nothing), and their records and replays are left out
-- of boards and lists. It hides and deletes nothing: when it ends or is lifted, everything shows again.
alter table players
    add column banned_at timestamptz,
    add column banned_by text references players (id),
    add column ban_reason text,
    -- Null: until unbanned.
    add column banned_until timestamptz;

create index players_banned on players (banned_at desc) where banned_at is not null;
