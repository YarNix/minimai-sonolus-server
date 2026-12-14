// What each role may do. Roles are given by hand in the database (`players.roles`); ADMIN_USER_IDS also counts
// as `admin`. Every check asks `can`, never a role.

export type Role = 'admin' | 'moderator'

export const PERMISSIONS = {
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
} as const satisfies Record<string, readonly Role[]>

export type Permission = keyof typeof PERMISSIONS

/** Whether a player holding these roles may do this: any one of their roles is enough. */
export const can = (roles: readonly Role[], permission: Permission) =>
    roles.some((role) => (PERMISSIONS[permission] as readonly Role[]).includes(role))
