-- What a player may do beyond playing: `admin` or `moderator`. What each role allows is PERMISSIONS in
-- src/admin/permissions.ts. Set by hand (`update players set roles = array['admin'] where id = '<64 hex>'`);
-- sign-in never changes it. ADMIN_USER_IDS still makes admins too, for a server without a database.
alter table players add column roles text[] not null default '{}';
alter table players add constraint players_roles_known check (roles <@ array['admin', 'moderator']::text[]);
