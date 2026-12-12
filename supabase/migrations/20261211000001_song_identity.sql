-- Who a song is, so ingest keeps its key: matched by (zetaraku_id, title), else by (folder_id, zetaraku_id). Written
-- by every record of the catalog; added_at only once. Null in rows recorded before this, until they are filled.
alter table songs add column zetaraku_id text, add column title text, add column added_at timestamptz;
create index songs_identity on songs (zetaraku_id, title);
