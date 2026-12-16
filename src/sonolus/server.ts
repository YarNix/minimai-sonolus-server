// The Sonolus server: the shared context, then each screen installs its handlers on it.
import { type AppDeps, createContext } from './context.js'
import { createHttp } from './http.js'
import { installHome } from './home.js'
import { installLevels } from './levels.js'
import { installPlaylists } from './playlists.js'
import { installResults } from './replays.js'

export { type AppDeps, DEFAULT_PACK_ITEM, ROBOTS_TXT } from './context.js'

export const createApp = (deps: AppDeps) => {
    const shared = createContext(deps)
    const { sonolus, reload, ratings, hidden } = shared
    // Results first: the level screen shows their leaderboards (none without results).
    const results = deps.results ? installResults(shared, deps.results) : undefined
    installLevels(shared, results?.leaderboardsFor ?? (async () => []))
    installPlaylists(shared)
    installHome(shared)
    const app = createHttp(shared)
    /** What the catalog serves now, for the status post: songs, levels, unbuildable levels, hidden songs. */
    const counts = () => ({
        songs: shared.view.catalog.songs.length,
        levels: shared.view.entries.length,
        unbuildable: shared.view.staffOnly.filter((e) => e.staffOnly.unbuildable).length,
        hidden: hidden.size,
    })
    return { app, sonolus, reload, catalog: () => shared.view.catalog, counts, ratingsIdle: () => ratings?.idle() ?? Promise.resolve() }
}
