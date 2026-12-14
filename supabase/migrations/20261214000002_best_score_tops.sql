-- A player's best clear grade and best DX score on a board, each from whichever accepted play got it; the rest of
-- the row is the play with the best achievement. Grades best first: AP_PLUS, AP, FC_PLUS, FC, NONE.
alter table best_scores add column top_grade text, add column top_dx_score int;

update best_scores s set
    top_grade = (
        select g.grade from (
            select s.grade
            union all
            select r.grade from replays r where r.player_id = s.player_id and r.leaderboard_id = s.leaderboard_id and r.accepted
        ) g
        order by array_position(array['AP_PLUS', 'AP', 'FC_PLUS', 'FC', 'NONE'], g.grade) nulls last
        limit 1
    ),
    top_dx_score = greatest(
        s.dx_score,
        (select max(r.dx_score) from replays r where r.player_id = s.player_id and r.leaderboard_id = s.leaderboard_id and r.accepted)
    );

alter table best_scores alter column top_grade set not null, alter column top_dx_score set not null;
