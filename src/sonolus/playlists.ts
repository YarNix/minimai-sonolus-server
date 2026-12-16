// The playlist screen, and a song's background, which answers once built.

import { paginate } from '../catalog/search.js'
import { BACKGROUND_PREFIX, toBackgroundModel } from './levelItem.js'
import { type ServerContext } from './context.js'

export const installPlaylists = (shared: ServerContext) => {
    const {
        seed,
        sonolus,
        itemDeps,
        playlistModel,
        playlistsOf,
        playlistSection,
        RANDOM,
        NEWEST,
        OLDEST,
        newest,
        oldest,
        listed,
        songOf,
        songsOf,
        bestsFor,
        seesProblems,
        playlistSearchesFor,
        staffOnlyPlaylistModel,
    } = shared
    sonolus.playlist.infoHandler = async ({ session }) => {
        const bests = await bestsFor(session)
        return {
            searches: playlistSearchesFor(await seesProblems(session)),
            sections: [
                playlistSection('#RANDOM', shared.view.relations.randomSongs(seed()).map(songOf), RANDOM, bests),
                playlistSection('#NEWEST', newest().map(songOf), NEWEST, bests),
                playlistSection('#OLDEST', oldest().map(songOf), OLDEST, bests),
            ].filter((section) => section.items.length > 0),
            banner: sonolus.banner,
        }
    }

    sonolus.playlist.listHandler = async ({ search, page, session }) => {
        const sees = await seesProblems(session)
        const bests = await bestsFor(session)
        const forms = playlistSearchesFor(sees)
        if (search.type === 'hidden') {
            const { pageCount, items } = paginate(sees ? shared.view.staffOnlyPlaylists : [], page)
            return { searches: forms, pageCount, items: items.map((playlist) => staffOnlyPlaylistModel(playlist, bests)) }
        }
        const { pageCount, items } = paginate(playlistsOf(songsOf(listed(search))), page)
        return { searches: forms, pageCount, items: items.map((playlist) => playlistModel(playlist, bests)) }
    }

    sonolus.playlist.detailsHandler = async ({ itemName, session }) => {
        const visible = shared.view.playlistsByName.get(itemName)
        const staffOnly = visible
            ? undefined
            : (await seesProblems(session))
              ? shared.view.staffOnlyPlaylistsByName.get(itemName)
              : undefined
        const playlist = visible ?? staffOnly
        if (!playlist) return 404
        const bests = await bestsFor(session)
        if (staffOnly) {
            const item = staffOnlyPlaylistModel(staffOnly, bests)
            return { item, description: item.description, actions: {}, hasCommunity: false, leaderboards: [], sections: [] }
        }
        const item = playlistModel(playlist, bests)
        const others = shared.view.relations
            .randomSongs(seed(), playlist.songs[0])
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
        const song = shared.view.songsByBackground.get(ctx.itemName)
        const item = song && toBackgroundModel(song, itemDeps)
        if (!item) return 404
        return { item, actions: sonolus.background.actions, hasCommunity: false, leaderboards: [], sections: [] }
    }
}
