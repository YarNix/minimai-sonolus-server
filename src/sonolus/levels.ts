// The level screen: its sections, lists (the #MISCELLANEOUS search too), details and actions.

import { paginate } from '../catalog/search.js'
import { editForm } from '../admin/edit.js'
import { allowed } from '../admin/sonolus.js'
import { setSongHidden } from '../db/levels.js'
import { archiveBoard, boardActions, reopenBoard } from '../db/leaderboards.js'
import { toProblems } from './forms.js'
import { reasonOf } from './users.js'
import { type LeaderboardsFor, type ServerContext } from './context.js'

export const installLevels = (shared: ServerContext, leaderboardsFor: LeaderboardsFor) => {
    const {
        hidden,
        overrides,
        levelOverrides,
        seed,
        sonolus,
        ratings,
        levelModel,
        levelSection,
        RANDOM,
        NEWEST,
        OLDEST,
        newest,
        oldest,
        listed,
        searchFor,
        textOption,
        admin,
        sessions,
        record,
        may,
        db,
        bestsFor,
        isAdminRequest,
        seesProblems,
        canHide,
        edits,
        editLevel,
        levelSearchesFor,
        problemLines,
        problemLevelModel,
    } = shared
    sonolus.level.infoHandler = async ({ session }) => {
        const bests = await bestsFor(session)
        return {
            searches: levelSearchesFor(await seesProblems(session)),
            sections: [
                levelSection('#RANDOM', shared.view.relations.randomSongs(seed()), RANDOM, bests),
                levelSection('#NEWEST', newest(), NEWEST, bests),
                levelSection('#OLDEST', oldest(), OLDEST, bests),
            ].filter((section) => section.items.length > 0),
            banner: sonolus.banner,
        }
    }

    sonolus.level.listHandler = async ({ search, page, session }) => {
        const sees = await seesProblems(session)
        const bests = await bestsFor(session)
        const forms = levelSearchesFor(sees)
        if (search.type === 'problems') {
            // Anyone can ask for it by hand; only admins and moderators get anything.
            const kinds = toProblems(search.options)
            const found = sees ? shared.view.problems.filter((entry) => kinds.some((kind) => entry.problems[kind])) : []
            const { pageCount, items } = paginate(found, page)
            return { searches: forms, pageCount, items: items.map((entry) => problemLevelModel(entry, entry.problems, bests)) }
        }
        const { pageCount, items } = paginate(listed(search), page)
        return { searches: forms, pageCount, items: items.map((entry) => levelModel(entry, bests)) }
    }

    sonolus.level.detailsHandler = async ({ itemName, session }) => {
        const asAdmin = await isAdminRequest(session)
        const sees = await seesProblems(session)
        const visible = shared.view.byName.get(itemName)
        // A hidden or unbuildable level opens for admins (to show it again or fix it) and moderators (to look).
        const staffOnly = visible ? undefined : sees ? shared.view.staffOnlyByName.get(itemName) : undefined
        const entry = visible ?? staffOnly
        if (!entry) return 404
        const bests = await bestsFor(session)
        const problems = {
            hidden: staffOnly?.staffOnly.hidden ?? false,
            unbuildable: staffOnly?.staffOnly.unbuildable ?? false,
            notesDiff: entry.chart.notesDiff !== undefined,
        }
        const item = sees ? problemLevelModel(entry, problems, bests) : levelModel(entry, bests)
        // The level's description is a plain string (`levelDescription`); the reasons go in front of it.
        const why = sees ? problemLines(entry.chart) : []
        const description = why.length
            ? [...why, typeof item.description === 'string' ? item.description : ''].filter(Boolean).join('\n')
            : item.description
        const { songKey } = entry.song
        const current = {
            ...overrides.get(songKey),
            ...(levelOverrides.has(itemName) ? { data: levelOverrides.get(itemName)!.dataKey } : {}),
        }
        const viewer = sessions && session ? await sessions.user(session) : undefined
        const boards = visible && db && may(viewer, 'boards.archive') ? await boardActions(db, itemName) : {}
        const actions = {
            ...(asAdmin && canHide ? { ...(hidden.has(songKey) ? { show: true } : { hide: true }), edit: editForm(current) } : {}),
            ...(visible && admin && may(viewer, 'catalog') ? { reingest: true } : {}),
            ...(boards.archive ? { archiveBoard: true } : {}),
            ...(boards.reopen ? { reopenBoard: true } : {}),
        }
        if (staffOnly) return { item, description, actions, hasCommunity: false, leaderboards: [], sections: [] }
        const related = shared.view.relations.related(entry, seed())
        const designer = entry.chart.designer
        return {
            item,
            description,
            actions,
            hasCommunity: false,
            leaderboards: await leaderboardsFor(entry, session),
            sections: [
                levelSection('#OTHER_DIFFICULTIES', related.otherDifficulties, undefined, bests),
                levelSection('#OTHER_VERSIONS', related.otherVersions, undefined, bests),
                levelSection('#SAME_ARTISTS', related.sameArtist, searchFor(textOption('artist', entry.song.artist)), bests),
                levelSection('#SAME_AUTHOR', related.sameDesigner, searchFor(textOption('designer', designer)), bests),
                levelSection('#RANDOM', related.random, RANDOM, bests),
            ].filter((section) => section.items.length > 0),
        }
    }

    // Hide or show a level's song, edit it, or archive or reopen its board. Anyone can call the route, so the
    // permission is checked here again.
    sonolus.level.submitActionHandler = async ({ session, itemName, value }) => {
        if (value.type === 'reingest') {
            const user = sessions && session ? await sessions.user(session) : undefined
            if (!user) return 401
            const entry = shared.view.byName.get(itemName)
            if (!admin || !entry || !may(user, 'catalog')) return 404
            const { folderId, songKey } = entry.song
            return admin.maintenance.start(`admin ${user.handle}`, user, { kind: 'reingest', folderId, songKey })
                ? { key: '', hashes: [], shouldUpdateItem: true }
                : 400
        }
        if (value.type === 'archiveBoard' || value.type === 'reopenBoard') {
            const user = sessions && session ? await sessions.user(session) : undefined
            if (!user) return 401
            if (!db || !may(user, 'boards.archive') || !shared.view.byName.has(itemName)) return 404
            const archiving = value.type === 'archiveBoard'
            const reason = archiving ? reasonOf(value.options.reason) : undefined
            const board = archiving
                ? await archiveBoard(db, { levelName: itemName, by: user.id, ...(reason ? { reason } : {}) })
                : await reopenBoard(db, itemName)
            if (board === undefined) return 400
            const line = `${user.name}#${user.handle} ${archiving ? 'archived' : 'reopened'} board ${board} of ${itemName}${reason ? `: ${reason}` : ''}`
            admin?.log?.(line)
            record({
                actor: user,
                kind: archiving ? 'board.archive' : 'board.reopen',
                target: itemName,
                title: line,
                detail: { board, ...(reason ? { reason } : {}) },
            })
            ratings?.recompute()
            return { key: '', hashes: [], shouldUpdateItem: true }
        }
        const entry = shared.view.byName.get(itemName) ?? shared.view.staffOnlyByName.get(itemName)
        if (!admin || !db || !entry) return 404
        if (!(await admin.sessions.user(session))) return 401
        const user = await allowed(admin, session, 'songs.edit')
        if (!user) return 404
        if (value.type === 'edit') return edits!.submit(entry.song, editLevel(itemName), user, value.rawOptions)
        if (value.type !== 'hide' && value.type !== 'show') return 400
        const hide = value.type === 'hide'
        const { songKey } = entry.song
        if (!(await setSongHidden(db, songKey, hide))) return 400
        if (hide) hidden.add(songKey)
        else hidden.delete(songKey)
        shared.rebuildView()
        ratings?.recompute()
        const line = `${user.name}#${user.handle} ${hide ? 'hid' : 'showed'} ${songKey}`
        admin.log?.(line)
        record({ actor: user, kind: hide ? 'song.hide' : 'song.show', target: songKey, title: line })
        return { key: '', hashes: [], shouldUpdateItem: true }
    }
    // The files of an Edit: only the admin who submitted it may upload them.
    const editingAdmin = async (session: string | undefined, itemName: string) => {
        if (!admin || !edits || !(shared.view.byName.has(itemName) || shared.view.staffOnlyByName.has(itemName))) return 404
        if (!(await admin.sessions.user(session))) return 401
        return (await allowed(admin, session, 'songs.edit')) ?? 404
    }
    sonolus.level.preUploadActionHandler = async ({ session, itemName, key }) => {
        const user = await editingAdmin(session, itemName)
        if (typeof user === 'number') return user
        return edits!.preUpload(key, user) ? true : 400
    }
    sonolus.level.uploadActionHandler = async ({ session, itemName, key, files }) => {
        const user = await editingAdmin(session, itemName)
        if (typeof user === 'number') return user
        return edits!.upload(key, user, files)
    }
}
