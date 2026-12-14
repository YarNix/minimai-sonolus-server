-- Each player's rating, worked out by the server from their best scores and the catalog it serves, kept for the
-- ranking. 0 for a player without a rated best.
alter table players
    add column rating int not null default 0,
    -- When it last changed: who reached a rating first ranks first.
    add column rating_at timestamptz;

create index players_rating on players (rating desc, rating_at) where rating > 0;
