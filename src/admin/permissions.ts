// What each role may do. Roles are given by hand in the database (`players.roles`); `admin.userIds` in config.json
// also count as `admin`. Every check asks `can`, never a role.

export type Role = 'admin' | 'moderator'

export const PERMISSIONS = {
    /** Song and level edits, hiding songs. */
    'songs.edit': ['admin'],
    /** The levels' #MISCELLANEOUS search (hidden, unbuildable, notes diff), the playlists' Hidden search, and opening what they list. */
    'songs.problem.search': ['admin', 'moderator'],
    /** The maintenance post: its status, running maintenance, reloading the catalog. */
    catalog: ['admin'],
    /** Banning and unbanning players; seeing banned players (the Banned section and search, their profiles). */
    'players.ban': ['admin', 'moderator'],
    /** Deleting and restoring replays (the Deleted search too), and removing a record whose replay is gone. */
    'replays.moderate': ['admin', 'moderator'],
    /** Writing, editing, pinning and deleting announcements (posts). */
    'posts.write': ['admin'],
    /** The #LOG button and the moderation kinds of the activity log (replays, records, bans, boards). */
    'activity.moderation': ['admin', 'moderator'],
    /** Every kind of the activity log. */
    'activity.all': ['admin'],
    /** The status post. */
    'status.read': ['admin', 'moderator'],
    /** The status post's actions. */
    'status.run': ['admin'],
    /** Archiving a level's board by hand, and reopening it. */
    'boards.archive': ['admin'],
} as const satisfies Record<string, readonly Role[]>

export type Permission = keyof typeof PERMISSIONS

/** The roles a player holds: their own, and `admin` when `admin.userIds` names them. The one place that merges. */
export const rolesOf = (user: { id: string; roles: readonly Role[] }, adminIds: ReadonlySet<string>): readonly Role[] =>
    adminIds.has(user.id) ? [...user.roles, 'admin'] : user.roles

/** Whether a player holding these roles may do this: any one of their roles is enough. */
export const can = (roles: readonly Role[], permission: Permission) =>
    roles.some((role) => (PERMISSIONS[permission] as readonly Role[]).includes(role))
