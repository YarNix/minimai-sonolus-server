-- A background made from an admin's cover upload, served in place of the one made from Drive's cover. It goes when
-- the cover upload is reverted.
alter table songs add column background_key_override text references resources (key);
