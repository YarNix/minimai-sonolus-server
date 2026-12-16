// The Sonolus server: the parts every screen draws on, built in order (each from the ones before it), then each screen
// installs its handlers with the parts it uses.
import { ResourceIndex } from '../files/route.js'
import type { AppDeps } from './appDeps.js'
import { createHttp } from './http.js'
import { installHome } from './home.js'
import { installLevels } from './levels.js'
import { createAdmin } from './parts/admin.js'
import { createAuth } from './parts/auth.js'
import { createCatalogState } from './parts/catalog.js'
import { createItems } from './parts/items.js'
import { createSonolus } from './parts/sonolus.js'
import { installPlaylists } from './playlists.js'
import { installResults } from './replays.js'

export type { AppDeps } from './appDeps.js'
export { ROBOTS_TXT } from './http.js'
export { DEFAULT_PACK_ITEM } from './parts/items.js'

export const createApp = (deps: AppDeps) => {
    const db = deps.results?.db
    const resources = deps.resources ?? new ResourceIndex()
    // The Sonolus instance first: the catalog state's reload writes its search forms, the items read them and its pack.
    const sonolus = createSonolus({ config: deps.config, catalog: deps.catalog, results: deps.results !== undefined })
    const auth = createAuth({
        sessions: deps.sessions,
        adminSessions: deps.admin?.sessions,
        adminIds: deps.admin?.adminIds ?? new Set(),
        db,
    })
    const catalogState = createCatalogState({
        sonolus,
        catalog: deps.catalog,
        hiddenSongs: deps.hiddenSongs,
        songOverrides: deps.songOverrides,
        levelOverrides: deps.levelOverrides,
        store: deps.store,
        builders: deps.builders,
        resources,
        publisher: deps.publisher,
        onBuildError: deps.onBuildError,
        shuffleSeed: deps.shuffleSeed,
        ratingsDb: db,
    })
    const items = createItems({ sonolus, catalogState, resources, publisher: deps.publisher, coverCdns: deps.config.coverCdns })
    const adminTools = createAdmin({
        admin: deps.admin,
        activity: deps.activity,
        db,
        catalogState,
        store: deps.store,
        resources,
        uploadTools: deps.uploadTools,
        publisher: deps.publisher,
    })
    const parts = { sonolus, auth, catalogState, items, adminTools, db }
    // Results first: the level screen shows their leaderboards (none without results).
    const results = deps.results ? installResults({ ...parts, deps }, deps.results) : undefined
    installLevels(parts, results?.leaderboardsFor ?? (async () => []))
    installPlaylists(parts)
    installHome({ ...parts, deps })
    const app = createHttp({ ...parts, deps })
    /** What the catalog serves now, for the status post: songs, levels, unbuildable levels, hidden songs. */
    const counts = () => {
        const view = catalogState.current()
        return {
            songs: view.catalog.songs.length,
            levels: view.entries.length,
            unbuildable: view.staffOnly.filter((e) => e.staffOnly.unbuildable).length,
            hidden: catalogState.hiddenCount(),
        }
    }
    return {
        app,
        sonolus,
        reload: catalogState.reload,
        catalog: () => catalogState.current().catalog,
        counts,
        ratingsIdle: () => catalogState.ratings?.idle() ?? Promise.resolve(),
    }
}
