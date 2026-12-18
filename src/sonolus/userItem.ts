// A player as the user item an item's `authorUser` carries: the same name and title as their profile, so the app and
// the web UI open it from the author.
import type { UserItemModel } from '@sonolus/express'

export const playerUserItem = (player: { id: string; name: string; handle: string }): UserItemModel => ({
    name: player.id,
    title: `${player.name}#${player.handle}`,
    handle: player.handle,
    tags: [],
})

/** The author's user item when a player is the author, else nothing (the server, a schedule). */
export const authorUserOf = (id: string | undefined, name: string | undefined, handle: string | undefined) =>
    id !== undefined && name !== undefined && handle !== undefined ? { authorUser: playerUserItem({ id, name, handle }) } : {}
