// What each role may do. Roles are given by hand in the database (`players.roles`); ADMIN_USER_IDS also counts
// as `admin`. Every check asks `can`, never a role.

export type Role = 'admin' | 'moderator'

export const PERMISSIONS = {
    /** Banning and unbanning players; seeing banned players (the Banned section and search, their profiles). */
    'players.ban': ['admin', 'moderator'],
    /** Deleting and restoring replays (the Deleted search too), and removing a record whose replay is gone. */
    'replays.moderate': ['admin', 'moderator'],
} as const satisfies Record<string, readonly Role[]>

export type Permission = keyof typeof PERMISSIONS

/** Whether a player holding these roles may do this: any one of their roles is enough. */
export const can = (roles: readonly Role[], permission: Permission) =>
    roles.some((role) => (PERMISSIONS[permission] as readonly Role[]).includes(role))
