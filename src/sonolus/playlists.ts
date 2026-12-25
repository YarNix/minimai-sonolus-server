// The playlist screen, and a song's background, which answers once built.

import { randomPage } from '../catalog/randomCursor.js'
import { paginate } from '../catalog/search.js'
import { BACKGROUND_PREFIX, toBackgroundModel } from './levelItem.js'
import type { Auth } from './parts/auth.js'
import type { CatalogState } from './parts/catalog.js'
import type { Items } from './parts/items.js'
import type { SonolusApp } from './parts/sonolus.js'

/** What this screen uses. */
export type PlaylistsParts = {
    sonolus: SonolusApp
    catalogState: CatalogState
    items: Items
    auth: Auth
}

export const installPlaylists = (parts: PlaylistsParts) => {
    const { sonolus, catalogState, auth } = parts
    const { seed, newest, oldest, listed, randomAt } = catalogState
    const {
        itemDeps,
        playlistModel,
        playlistsOf,
        playlistSection,
        RANDOM,
        NEWEST,
        OLDEST,
        songOf,
        songsOf,
        playlistSearchesFor,
        staffOnlyPlaylistModel,
    } = parts.items
    const { bestsFor, seesProblems } = auth
    sonolus.playlist.infoHandler = async ({ session }) => {
        const bests = await bestsFor(session)
        return {
            searches: playlistSearchesFor(await seesProblems(session)),
            sections: [
                playlistSection('#RANDOM', catalogState.current().relations.randomSongs(seed()).map(songOf), RANDOM, bests),
                playlistSection('#NEWEST', newest().map(songOf), NEWEST, bests),
                playlistSection('#OLDEST', oldest().map(songOf), OLDEST, bests),
            ].filter((section) => section.items.length > 0),
            banner: sonolus.banner,
        }
    }

    sonolus.playlist.listHandler = async ({ search, page, cursor, session }) => {
        const sees = await seesProblems(session)
        const bests = await bestsFor(session)
        const forms = playlistSearchesFor(sees)
        if (search.type === 'hidden') {
            const { pageCount, items } = paginate(sees ? catalogState.current().staffOnlyPlaylists : [], page)
            return { searches: forms, pageCount, items: items.map((playlist) => staffOnlyPlaylistModel(playlist, bests)) }
        }
        const at = randomAt(search, cursor)
        if (at) {
            const { items, ...pages } = randomPage(playlistsOf(songsOf(listed(search, at.seed))), at)
            return { searches: forms, ...pages, items: items.map((playlist) => playlistModel(playlist, bests)) }
        }
        const { pageCount, items } = paginate(playlistsOf(songsOf(listed(search))), page)
        return { searches: forms, pageCount, items: items.map((playlist) => playlistModel(playlist, bests)) }
    }

    sonolus.playlist.detailsHandler = async ({ itemName, session }) => {
        const visible = catalogState.current().playlistsByName.get(itemName)
        const staffOnly = visible
            ? undefined
            : (await seesProblems(session))
              ? catalogState.current().staffOnlyPlaylistsByName.get(itemName)
              : undefined
        const playlist = visible ?? staffOnly
        if (!playlist) return 404
        const bests = await bestsFor(session)
        if (staffOnly) {
            const item = staffOnlyPlaylistModel(staffOnly, bests)
            return { item, description: item.description, actions: {}, hasCommunity: false, leaderboards: [], sections: [] }
        }
        const item = playlistModel(playlist, bests)
        const others = catalogState
            .current()
            .relations.randomSongs(seed(), playlist.songs[0])
            .map(songOf)
            .filter((song) => !playlist.songs.includes(song))
        return {
            item,
            description: item.description,
            actions: sonolus.playlist.actions,
            hasCommunity: false,
            leaderboards: [],
            sections: [playlistSection('#RANDOM', others, RANDOM, bests)],
        }
    }

    // A song's background is carried inside its levels, and answers here once built; the list keeps the pack's.
    const packBackground = sonolus.background.detailsHandler
    sonolus.background.detailsHandler = async (ctx) => {
        if (!ctx.itemName.startsWith(BACKGROUND_PREFIX)) return packBackground(ctx)
        const song = catalogState.current().songsByBackground.get(ctx.itemName)
        const item = song && toBackgroundModel(song, itemDeps)
        if (!item) return 404
        return { item, actions: sonolus.background.actions, hasCommunity: false, leaderboards: [], sections: [] }
    }
}
