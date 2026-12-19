// What an activity row's post opens onto: the song, level, player or replay it changed, and a catalog run's lists of
// levels. Worked out from the row's target and detail when it is read; a thing that's gone gets no section.
import { CHANGE_LISTS, type LevelChanges } from '../admin/levelChanges.js'
import type { Permission } from '../admin/permissions.js'
import type { SessionUser } from '../admin/sessions.js'
import type { ActivityRow } from '../db/activity.js'
import type { Database } from '../db/database.js'
import { playerById } from '../db/players.js'
import { storedReplay } from '../db/results.js'
import type { CatalogState } from './parts/catalog.js'
import type { Items } from './parts/items.js'
import { toReplayModel } from './replayItem.js'
import { localized } from './text.js'
import { toUserModel } from './users.js'

/** The levels a catalog run's section shows; More opens the whole list. */
export const CHANGE_SECTION_SIZE = 5

export type ActivitySectionsDeps = {
    catalogState: CatalogState
    items: Pick<Items, 'itemDeps' | 'levelItemOf' | 'songItemOf' | 'levelRefModel'>
    db?: Database
    may: (user: SessionUser | undefined, permission: Permission) => boolean
}

const str = (value: unknown) => (typeof value === 'string' ? value : undefined)
const one = <T>(title: string, itemType: string, item: T | undefined) => (item ? [{ title, itemType, items: [item] }] : [])

export const createActivitySections = (deps: ActivitySectionsDeps) => {
    const { items } = deps
    const song = (songKey: string | undefined) => one(localized({ en: 'Song' }), 'playlist', songKey && items.songItemOf(songKey))
    const level = (name: string | undefined) => one('#LEVEL', 'level', name && items.levelItemOf(name))
    const player = async (id: string | undefined, viewer: SessionUser) => {
        const found = id && deps.db ? await playerById(deps.db, id) : undefined
        // A banned player is there only for those who may ban.
        const mayBan = deps.may(viewer, 'players.ban')
        return one('#PLAYER', 'user', found && (!found.ban || mayBan) ? toUserModel(found, mayBan) : undefined)
    }
    const replay = async (id: string | undefined) => {
        const found = id && /^\d+$/.test(id) && deps.db ? await storedReplay(deps.db, Number(id)) : undefined
        const entry = found && deps.catalogState.current().byName.get(found.levelName)
        return one('#REPLAY', 'replay', found && entry ? toReplayModel(found, entry, items.itemDeps) : undefined)
    }
    /** A catalog run's lists: five levels each, linked to the whole list. */
    const lists = (row: ActivityRow) => {
        const levels = row.detail.levels
        if (!levels || typeof levels !== 'object') return []
        return CHANGE_LISTS.flatMap(({ list, title }) => {
            const refs = (levels as LevelChanges)[list]
            if (!Array.isArray(refs) || refs.length === 0) return []
            return [
                {
                    title: localized(title),
                    itemType: 'level',
                    items: refs.slice(0, CHANGE_SECTION_SIZE).map(items.levelRefModel),
                    search: { value: { type: 'catalogRun', rawOptions: { log: String(row.id), list } } },
                },
            ]
        })
    }

    /** A row's sections, as `viewer` may see them (the post's own kinds aside: posts open theirs). */
    return async (row: ActivityRow, viewer: SessionUser): Promise<unknown[]> => {
        const d = row.detail
        switch (row.kind) {
            case 'song.hide':
            case 'song.show':
                return song(row.target)
            case 'song.edit':
                return row.ok === false ? level(row.target) : song(row.target)
            case 'song.reingest':
                return [...song(row.target), ...lists(row)]
            case 'level.data':
            case 'board.archive':
            case 'board.reopen':
                return level(row.target)
            case 'player.ban':
            case 'player.unban':
                return player(row.target, viewer)
            case 'replay.delete':
            case 'replay.restore':
                return [...(await replay(row.target)), ...(await player(str(d.player), viewer))]
            case 'record.remove':
                return [...(await player(row.target, viewer)), ...level(str(d.level))]
            case 'catalog.apply':
            case 'catalog.rollback':
                return lists(row)
            default:
                return []
        }
    }
}

export type ActivitySections = ReturnType<typeof createActivitySections>
