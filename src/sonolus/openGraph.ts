// Link previews: an item's page (`/levels/<name>`, `/posts/post-1`...) is the web UI's index.html with the item's Open
// Graph tags in place of the generic ones. A level's or replay's watch page (`/levels/<name>/watch`) previews as the item. Chat apps' preview bots run no JavaScript, so the server writes them.
// Answered before SonolusSpaShare, which serves anything that falls through (an unknown or hidden item: generic tags).
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { type NextFunction, type Request, type Response, Router } from 'express'

import type { CatalogState } from './parts/catalog.js'
import type { SonolusApp } from './parts/sonolus.js'
import type { Database } from '../db/database.js'
import { watchableReplay } from '../db/results.js'
import { type Preview, itemPreview, levelPreview, playlistPreview, postPreview, replayPreview, userPreview } from './previews.js'
import { replayIdOf } from './replayItem.js'
import { type I18n, type Texts, TEXTS_FILE, createI18n } from './sonolusText.js'

export const OG_TYPES = [
    'posts',
    'levels',
    'playlists',
    'replays',
    'users',
    'skins',
    'backgrounds',
    'effects',
    'particles',
    'engines',
] as const
export type OgType = (typeof OG_TYPES)[number]
/** The types the web UI has a watch page for. */
const WATCH_TYPES = ['levels', 'replays'] as const

/** The tags a page gets. No description keeps the page's own; a null image removes it. */
export type OpenGraph = { title: string; description?: string; image: string | null; url: string }

const escapeHtml = (text: string) =>
    text.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '&#10;')

const metaPattern = (attr: string, key: string) => new RegExp(`[ \\t]*<meta ${attr}="${key}" content="[^"]*"\\s*/?>\\r?\\n?`)

/** Sets a meta tag's content, adding the tag before `</head>` when missing; undefined removes it. */
const setMeta = (html: string, attr: 'property' | 'name', key: string, value: string | undefined) => {
    const pattern = metaPattern(attr, key)
    if (value === undefined) return html.replace(pattern, '')
    const tag = `<meta ${attr}="${key}" content="${escapeHtml(value)}" />`
    if (pattern.test(html)) return html.replace(pattern, (found) => found.replace(/<meta[^>]*>/, () => tag))
    return html.replace('</head>', () => `    ${tag}\n    </head>`)
}

/** index.html with the item's tags; the site name (`og:site_name`) and `og:type` stay as built. */
export const withOpenGraph = (html: string, og: OpenGraph) => {
    let out = setMeta(html, 'property', 'og:title', og.title)
    if (og.description !== undefined) {
        out = setMeta(out, 'property', 'og:description', og.description)
        out = setMeta(out, 'name', 'description', og.description)
    }
    out = setMeta(out, 'property', 'og:image', og.image ?? undefined)
    out = setMeta(out, 'property', 'og:url', og.url)
    out = setMeta(out, 'name', 'twitter:card', 'summary')
    // The site name is already escaped in the page.
    const site = /<meta property="og:site_name" content="([^"]*)"/.exec(out)?.[1]
    const title = `${escapeHtml(og.title)}${site ? ` - ${site}` : ''}`
    return out.replace(/<title>[^<]*<\/title>/, () => `<title>${title}</title>`)
}

/** A file's text, read again only when its modification time changes; undefined when it can't be read. */
const cachedFile = (path: string) => {
    let mtime = -1
    let text: string | undefined
    return async () => {
        const stats = await stat(path).catch(() => undefined)
        if (!stats) return undefined
        if (stats.mtimeMs !== mtime) {
            text = await readFile(path, 'utf8').catch(() => undefined)
            mtime = text === undefined ? -1 : stats.mtimeMs
        }
        return text
    }
}

export type PreviewOf = (type: OgType, name: string, i18n: I18n) => Promise<Preview | undefined>

export type OpenGraphDeps = {
    /** The built web UI: index.html, and the English texts web:build puts beside it. */
    publicPath: string
    address: string
    preview: PreviewOf
    log?: (line: string) => void
}

export const openGraphRouter = (deps: OpenGraphDeps) => {
    const index = cachedFile(join(deps.publicPath, 'index.html'))
    const textsFile = cachedFile(join(deps.publicPath, TEXTS_FILE))
    let texts: { source?: string; i18n: I18n } = { i18n: createI18n({}) }
    /** The texts as last read; none (keys stay as they are) until web:build has written them. */
    const i18n = async () => {
        const source = await textsFile()
        if (source !== texts.source) {
            let parsed: Texts = {}
            try {
                parsed = source ? (JSON.parse(source) as Texts) : {}
            } catch {
                deps.log?.(`link previews: ${TEXTS_FILE} is not JSON`)
            }
            texts = { source, i18n: createI18n(parsed) }
        }
        return texts.i18n
    }
    const absolute = (url: string) => (/^https?:\/\//.test(url) ? url : `${deps.address}${url.startsWith('/') ? '' : '/'}${url}`)

    const handle = async (req: Request<{ type: string; name: string }>, res: Response, next: NextFunction, watch = false) => {
        const { type, name } = req.params
        if (!(OG_TYPES as readonly string[]).includes(type)) return next()
        if (watch && !(WATCH_TYPES as readonly string[]).includes(type)) return next()
        try {
            const html = await index()
            if (!html) return next()
            const preview = await deps.preview(type as OgType, name, await i18n())
            if (!preview) return next()
            const image = preview.image === null ? null : absolute(preview.image ?? '/thumbnail.png')
            const url = `${deps.address}/${type}/${encodeURIComponent(name)}${watch ? '/watch' : ''}`
            res.type('html').send(withOpenGraph(html, { title: preview.title, description: preview.description, image, url }))
        } catch (error) {
            deps.log?.(`link preview ${req.originalUrl}: ${error instanceof Error ? error.message : String(error)}`)
            next()
        }
    }
    const router = Router()
    router.get('/:type/:name', (req, res, next) => void handle(req, res, next).catch(next))
    router.get('/:type/:name/watch', (req, res, next) => void handle(req, res, next, true).catch(next))
    return router
}

/** What a signed-out player may see, found by each group's own details handler, then built from the item's data. */
export const sonolusPreviews = (parts: { sonolus: SonolusApp; catalogState: CatalogState; db?: Database }): PreviewOf => {
    const { sonolus, catalogState, db } = parts
    const ctx = (itemName: string) => ({ itemName, session: undefined, localization: 'en', options: {}, rawOptions: {} }) as never
    /** The details, or undefined for a refusal (`404`, or `[401, message]`). */
    const found = <R>(response: R) =>
        typeof response === 'number' || Array.isArray(response) ? undefined : (response as Exclude<R, number | readonly unknown[]>)
    return async (type, name, i18n) => {
        const view = catalogState.current()
        switch (type) {
            case 'posts': {
                const details = found(await sonolus.post.detailsHandler(ctx(name)))
                return details && postPreview(i18n, details)
            }
            case 'levels': {
                const details = found(await sonolus.level.detailsHandler(ctx(name)))
                const entry = view.byName.get(name)
                return details && entry && levelPreview(entry, details.item.cover)
            }
            case 'playlists': {
                const details = found(await sonolus.playlist.detailsHandler(ctx(name)))
                const playlist = view.playlistsByName.get(name)
                return details && playlist && playlistPreview(playlist, details.item.thumbnail)
            }
            case 'replays': {
                const details = found(await sonolus.replay.detailsHandler(ctx(name)))
                const id = replayIdOf(name)
                const replay = details && db && id !== undefined ? await watchableReplay(db, id) : undefined
                const entry = replay && view.byName.get(replay.levelName)
                return (
                    details &&
                    replay &&
                    entry &&
                    replayPreview(replay, entry, typeof details.item.level === 'string' ? undefined : details.item.level.cover)
                )
            }
            case 'users': {
                const details = found(await sonolus.user.detailsHandler(ctx(name)))
                return details && userPreview(i18n, details)
            }
            default: {
                const details = found(await sonolus[GROUPS[type]].detailsHandler(ctx(name)))
                return details && itemPreview(i18n, details)
            }
        }
    }
}

const GROUPS = { skins: 'skin', backgrounds: 'background', effects: 'effect', particles: 'particle', engines: 'engine' } as const
