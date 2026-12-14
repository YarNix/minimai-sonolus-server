-- Deleting a replay hides it at once and keeps it, restorable, until the cleanup purges it some days later.
alter table replays
    add column deleted_at timestamptz,
    add column deleted_by text references players (id),
    add column delete_reason text,
    -- The player's best on the board when this replay was it, put back as it was at restore.
    add column deleted_best jsonb;

create index replays_deleted on replays (deleted_at) where deleted_at is not null;

-- Every stored replay with what a list shows of it, deleted ones too: moderators list those.
create view listed_replays with (security_invoker = true) as
select r.id, r.player_id, p.name as player_name, p.handle as player_handle, b.level_name, r.leaderboard_id,
       r.data_key, d.sha1 as data_hash, r.configuration_key, c.sha1 as configuration_hash,
       r.accepted, r.reason, r.achievement_units, r.dx_score, r.max_combo, r.grade, r.judgments,
       r.ended_by_challenge, r.created_at, r.level_data_key, l.sha1 as level_data_hash,
       r.deleted_at, r.deleted_by, r.delete_reason
  from replays r
  join players p on p.id = r.player_id
  join leaderboards b on b.id = r.leaderboard_id
  join resources d on d.key = r.data_key
  join resources c on c.key = r.configuration_key
  join resources l on l.key = r.level_data_key;

-- What anyone can watch: the replays not deleted.
create or replace view watchable_replays with (security_invoker = true) as
select * from listed_replays where deleted_at is null;
