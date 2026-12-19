// The Sonolus instance: every screen's forms and actions, with the pack's items installed. Built first: the catalog
// state's reload writes its search forms, and the item helpers read them and the pack's items.
import { Sonolus } from '@sonolus/express'

import { ADMIN_UPLOAD_BYTES } from '../../admin/edit.js'
import { ADMIN_ACTIONS, LEVEL_ACTIONS } from '../../admin/sonolus.js'
import { STATUS_ACTIONS } from '../../admin/status.js'
import type { Catalog } from '../../catalog/schema.js'
import { type Config, DEFAULT_ENGINE } from '../../config.js'
import { installItems } from '../engine.js'
import { type Searches, createSearches } from '../forms.js'
import { POST_ACTIONS, POST_CREATES, POST_SEARCHES } from '../posts.js'
import { REPLAY_ACTIONS, REPLAY_SEARCHES, USER_ACTIONS, USER_SEARCHES } from '../users.js'

/** The result screen's submit button: it shows only when a submit form exists. */
export const RESULT_SUBMITS = { replay: { title: '#SUBMIT', requireConfirmation: false, options: {} } }

/** The levels' search forms: all but the playlists' Hidden search. */
export const levelForms = ({ hidden: _hidden, ...forms }: Searches) => forms
/** The playlists' search forms: all but the levels' #MISCELLANEOUS search and their catalog run lists. */
export const playlistForms = ({ problems: _problems, catalogRun: _catalogRun, ...forms }: Searches) => forms

export type SonolusDeps = {
    config: Pick<Config, 'address' | 'packDir'> & Partial<Pick<Config, 'engine'>>
    /** The first catalog served: its search forms (a reload replaces them). */
    catalog: Catalog
    /** Whether results are submitted: the result screen's submit form. */
    results: boolean
}

export const createSonolus = (deps: SonolusDeps) => {
    const searches = createSearches(deps.catalog)
    const sonolus = new Sonolus({
        address: deps.config.address,
        fallbackLocale: 'en',
        level: { searches: levelForms(searches), actions: LEVEL_ACTIONS },
        playlist: { searches: playlistForms(searches) },
        post: { creates: POST_CREATES, searches: POST_SEARCHES, actions: { ...ADMIN_ACTIONS, ...POST_ACTIONS, ...STATUS_ACTIONS } },
        replay: { searches: REPLAY_SEARCHES, actions: REPLAY_ACTIONS },
        // Its types leave out `user`, though sonolus-express reads it as it does the other groups.
        ...({ user: { searches: USER_SEARCHES, actions: USER_ACTIONS } } as {}),
        levelResult: { submits: deps.results ? RESULT_SUBMITS : {} },
        // Up to an admin's four files (level data, music, cover, preview); a result's two replay files are held to
        // MAX_REPLAY_FILE_BYTES by its own upload handler.
        upload: { options: { limits: { fileSize: ADMIN_UPLOAD_BYTES, files: 4 } }, maxCount: 4 },
    })
    installItems(sonolus, deps.config.packDir, deps.config.engine ?? DEFAULT_ENGINE)
    sonolus.title = 'Minimai Server'
    return sonolus
}

export type SonolusApp = ReturnType<typeof createSonolus>
