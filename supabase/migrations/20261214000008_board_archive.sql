-- Boards an admin archives by hand stay archived: a play on the same notes and rules starts a new board, one epoch
-- higher, and settling boards never reopens one. Reopen Board undoes it while no newer board is open.
alter table leaderboards
    add column epoch int not null default 0,
    add column archived_by text references players (id),
    add column archive_reason text;
alter table leaderboards drop constraint leaderboards_level_name_notes_hash_score_rules_key;
alter table leaderboards add constraint leaderboards_board_key unique (level_name, notes_hash, score_rules, epoch);
