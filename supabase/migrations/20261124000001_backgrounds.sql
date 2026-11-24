-- Song backgrounds, made from each song's cover.

-- A built background image is a file like the others: background/image/<key>.
alter table resources drop constraint resources_kind_check;
alter table resources add constraint resources_kind_check
    check (kind in ('level_data', 'level_bgm', 'level_preview', 'level_cover', 'background_image', 'replay_data', 'replay_configuration'));

-- The song's background, written by ingest from its Drive cover, so the deletion scan sees it in use.
alter table songs add column background_key text;
