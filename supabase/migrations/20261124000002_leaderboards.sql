-- Leaderboards served, archived ones included.

-- When a board was archived, for its title (`Archived <date>`). Cleared when the board is reopened.
alter table leaderboards add column archived_at timestamptz;

-- Every stored replay is watchable, on the level data it was played on (kept while a replay refers to it): a replay
-- on an archived board too. The level data's key and hash are added at the end, as `create or replace` requires.
create or replace view watchable_replays with (security_invoker = true) as
select r.id, r.player_id, p.name as player_name, p.handle as player_handle, b.level_name, r.leaderboard_id,
       r.data_key, d.sha1 as data_hash, r.configuration_key, c.sha1 as configuration_hash,
       r.accepted, r.reason, r.achievement_units, r.dx_score, r.max_combo, r.grade, r.judgments,
       r.ended_by_challenge, r.created_at, r.level_data_key, l.sha1 as level_data_hash
  from replays r
  join players p on p.id = r.player_id
  join leaderboards b on b.id = r.leaderboard_id
  join resources d on d.key = r.data_key
  join resources c on c.key = r.configuration_key
  join resources l on l.key = r.level_data_key;
