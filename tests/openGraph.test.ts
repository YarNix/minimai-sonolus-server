import assert from 'node:assert/strict'
import { mkdtemp, utimes, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'

import { type ServiceUserProfile, Text } from '@sonolus/core'
import express from 'express'

import { Maintenance } from '../src/admin/maintenance.js'
import { simaiConverter } from '../src/converter/index.js'
import { type Database } from '../src/db/database.js'
import { recordLevels } from '../src/db/levels.js'
import { DbSessions } from '../src/db/sessions.js'
import { createBuilders } from '../src/files/builders.js'
import { openGraphRouter, withOpenGraph } from '../src/sonolus/openGraph.js'
import { createApp } from '../src/sonolus/server.js'
import { TEXTS_FILE } from '../src/sonolus/sonolusText.js'
import { copyPack, ingestSample, migratedDatabase } from './support.js'

// The web UI's head as web:build writes it.
const INDEX = `<!doctype html>
<html lang="en">
    <head>
        <meta charset="UTF-8" />
        <meta name="description" content="Play charts in Sonolus!" />
        <meta property="og:site_name" content="Test Server" />
        <meta property="og:title" content="Test Server" />
        <meta property="og:description" content="Play charts in Sonolus!" />
        <meta property="og:image" content="http://localhost/thumbnail.png" />
        <meta property="og:type" content="website" />
        <meta property="og:url" content="http://localhost" />
        <title>Test Server</title>
    </head>
    <body><div id="app"></div></body>
</html>
`

/** The content of a meta tag, decoded as a browser would; undefined without the tag. */
const meta = (html: string, key: string) => {
    const content = new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`).exec(html)?.[1]
    return content
        ?.replaceAll('&#10;', '\n')
        .replaceAll('&quot;', '"')
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&')
}
const titleOf = (html: string) => /<title>([^<]*)<\/title>/.exec(html)?.[1]
const count = (html: string, text: string) => html.split(text).length - 1

describe('withOpenGraph', () => {
    const og = {
        title: 'Item title',
        description: 'Line one\nLine two',
        image: 'http://localhost/files/image',
        url: 'http://localhost/levels/x',
    }
    /** The tags the page ends up with, by key. */
    const tags = (html: string) =>
        Object.fromEntries([...html.matchAll(/<meta (?:property|name)="([^"]+)" content="[^"]*"/g)].map((m) => [m[1]!, meta(html, m[1]!)]))
    it('replaces the item’s tags and <title>, keeps the site name and type, and adds twitter:card', () => {
        assert.deepEqual(tags(withOpenGraph(INDEX, og)), {
            description: 'Line one\nLine two',
            'og:site_name': 'Test Server',
            'og:title': 'Item title',
            'og:description': 'Line one\nLine two',
            'og:image': 'http://localhost/files/image',
            'og:type': 'website',
            'og:url': 'http://localhost/levels/x',
            'twitter:card': 'summary',
        })
        assert.equal(titleOf(withOpenGraph(INDEX, og)), 'Item title - Test Server')
    })
    it('gives the same page when run again: each tag once', () => {
        const once = withOpenGraph(INDEX, og)
        assert.equal(withOpenGraph(once, og), once)
    })
    it('carries any text through: escaped in the page, the same once read back', () => {
        const values = [
            '"',
            "'",
            '&',
            '<',
            '>',
            '\n',
            '$&',
            "$'",
            '$1',
            '&amp;',
            '&#10;',
            '</title>',
            '"><script>',
            'Ａ＆Ｂ',
            '日本語',
            '😀',
            '',
        ]
        for (const value of values) {
            const text = `a${value}b`
            const html = withOpenGraph(INDEX, { ...og, title: text, description: text })
            assert.equal(meta(html, 'og:title'), text, JSON.stringify(value))
            assert.equal(meta(html, 'og:description'), text, JSON.stringify(value))
            assert.equal(count(html, '<title>'), 1)
            assert.doesNotMatch(html.replace(/<meta [^>]*>/g, '').replace(/<title>[^<]*<\/title>/, ''), /a.?b/, JSON.stringify(value))
        }
    })
    it('removes og:image for no image, and keeps the generic description without one', () => {
        const html = withOpenGraph(INDEX, { ...og, image: null, description: undefined })
        assert.equal(meta(html, 'og:image'), undefined)
        assert.equal(meta(html, 'og:description'), 'Play charts in Sonolus!')
        assert.equal(meta(html, 'description'), 'Play charts in Sonolus!')
    })
    it('adds before </head> any tag the page lacks, whichever it is', () => {
        for (const key of ['og:title', 'og:description', 'og:image', 'og:url', 'description']) {
            const page = INDEX.replace(new RegExp(`\\s*<meta (?:property|name)="${key}"[^>]*>`), '')
            assert.equal(meta(page, key), undefined, key)
            const html = withOpenGraph(page, og)
            assert.equal(meta(html, key), tags(withOpenGraph(INDEX, og))[key], key)
            assert.ok(html.indexOf(`"${key}"`) < html.indexOf('</head>'), key)
        }
    })
    it('names the item alone in <title> when the page has no site name', () => {
        assert.equal(titleOf(withOpenGraph(INDEX.replace(/\s*<meta property="og:site_name"[^>]*>/, ''), og)), 'Item title')
    })
})

describe('openGraphRouter', () => {
    const serve = async (preview: Parameters<typeof openGraphRouter>[0]['preview'], lines: string[] = []) => {
        const dir = await mkdtemp(join(tmpdir(), 'og-'))
        await writeFile(join(dir, 'index.html'), INDEX)
        await writeFile(join(dir, TEXTS_FILE), JSON.stringify({ [Text.Pinned]: 'Pinned' }))
        const app = express()
        app.use(openGraphRouter({ publicPath: dir, address: 'http://localhost', preview, log: (line) => lines.push(line) }))
        app.use((_req, res) => void res.status(299).send('fell through'))
        const server = app.listen(0)
        const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        return { dir, base, close: () => server.close() }
    }
    it('makes a relative image absolute, keeps an absolute one, and falls back to the thumbnail', async () => {
        const images: Record<string, string | undefined> = { a: '/files/cover', b: 'https://cdn.example/c.png', c: undefined }
        const s = await serve(async (_type, name) => ({ title: name, image: images[name] }))
        const image = async (name: string) => meta(await (await fetch(`${s.base}/levels/${name}`)).text(), 'og:image')
        assert.equal(await image('a'), 'http://localhost/files/cover')
        assert.equal(await image('b'), 'https://cdn.example/c.png')
        assert.equal(await image('c'), 'http://localhost/thumbnail.png')
        s.close()
    })
    it('gives the preview the web UI’s English texts', async () => {
        const s = await serve(async (_type, name, i18n) => ({ title: i18n.i18nText(name) }))
        assert.equal(meta(await (await fetch(`${s.base}/posts/${encodeURIComponent(Text.Pinned)}`)).text(), 'og:title'), 'Pinned')
        s.close()
    })
    it('falls through for another path, an unknown item, and a throw (logged)', async () => {
        const lines: string[] = []
        const s = await serve(async (_type, name) => {
            if (name === 'boom') throw new Error('boom')
            return name === 'gone' ? undefined : { title: name }
        }, lines)
        for (const path of ['/rooms/x', '/levels/gone', '/levels/boom', '/levels/x/y'])
            assert.equal((await fetch(`${s.base}${path}`)).status, 299, path)
        assert.equal(lines.length, 1)
        assert.match(lines[0]!, /\/levels\/boom/)
        s.close()
    })
    it('previews a level’s and a replay’s watch link like the item, at the watch link', async () => {
        const asked: string[] = []
        const s = await serve(async (type, name) => (asked.push(`${type}/${name}`), { title: name, image: '/files/cover' }))
        for (const type of ['levels', 'replays']) {
            const html = await (await fetch(`${s.base}/${type}/a%20b/watch`)).text()
            assert.equal(meta(html, 'og:title'), 'a b', type)
            assert.equal(meta(html, 'og:image'), 'http://localhost/files/cover', type)
            assert.equal(meta(html, 'og:url'), `http://localhost/${type}/a%20b/watch`, type)
        }
        assert.deepEqual(asked, ['levels/a b', 'replays/a b'])
        s.close()
    })
    it('gives other types’ watch paths the generic page', async () => {
        const s = await serve(async (_type, name) => ({ title: name }))
        for (const path of ['/skins/x/watch', '/posts/x/watch', '/users/x/watch', '/levels/x/watch/y'])
            assert.equal((await fetch(`${s.base}${path}`)).status, 299, path)
        s.close()
    })
    it('falls through when index.html is empty, and shows a rewritten one without a restart', async () => {
        const s = await serve(async (_type, name) => ({ title: name }))
        const index = join(s.dir, 'index.html')
        await writeFile(index, '')
        await utimes(index, new Date(), new Date(Date.now() + 5_000))
        assert.equal((await fetch(`${s.base}/levels/x`)).status, 299)
        await writeFile(index, INDEX.replace('Test Server</title>', 'Renamed</title>'))
        await utimes(index, new Date(), new Date(Date.now() + 10_000))
        const response = await fetch(`${s.base}/levels/x`)
        assert.equal(response.status, 200)
        assert.match(response.headers.get('content-type') ?? '', /text\/html; charset=utf-8/)
        assert.ok((await response.text()).includes('<title>x - Test Server</title>'))
        s.close()
    })
})

describe('link previews in the app', async () => {
    const sample = await ingestSample()
    const songs = sample.catalog.songs.filter((s) => s.status === 'available' && s.charts.some((c) => c.unbuildable === undefined))
    const [shown, hidden] = songs as [(typeof songs)[number], (typeof songs)[number]]
    const shownChart = shown.charts.find((c) => c.unbuildable === undefined)!
    const hiddenChart = hidden.charts.find((c) => c.unbuildable === undefined)!
    const ADMIN = 'a'.repeat(64)
    let db: Database
    let base: string
    let admin: string
    let close: () => void
    before(async () => {
        db = await migratedDatabase()
        await recordLevels(db, sample.catalog)
        const sessions = new DbSessions(db)
        admin = (await sessions.create({ id: ADMIN, handle: 'admin', name: 'Admin' } as unknown as ServiceUserProfile)).session
        await db.query(`update players set roles = array['admin'] where id = $1`, [ADMIN])
        const dir = await mkdtemp(join(tmpdir(), 'og-app-'))
        await writeFile(join(dir, 'index.html'), INDEX)
        const { app } = createApp({
            config: { address: 'http://localhost', packDir: await copyPack() },
            catalog: sample.catalog,
            store: sample.store,
            builders: createBuilders(sample.sources, simaiConverter),
            sessions,
            results: { db, mode: 'log', log: () => undefined },
            admin: {
                sessions,
                adminIds: new Set(),
                maintenance: new Maintenance(() => []),
                reloadCatalog: async () => 0,
                log: () => undefined,
            },
            hiddenSongs: new Set([hidden.songKey]),
            posts: [],
            share: { mode: 'spa', publicPath: dir },
        })
        const server = app.listen(0)
        base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
        close = () => server.close()
    })
    after(async () => (close(), await db.close()))
    const page = async (path: string, session?: string) => {
        const response = await fetch(`${base}${path}`, { headers: session ? { 'sonolus-session': session } : {} })
        return { status: response.status, html: await response.text() }
    }
    const isGeneric = (html: string) => meta(html, 'og:title') === 'Test Server' && titleOf(html) === 'Test Server'

    it('previews a level: its level and title, and its cover', async () => {
        const { status, html } = await page(`/levels/${shownChart.name}`)
        assert.equal(status, 200)
        assert.equal(meta(html, 'og:title'), `[${shownChart.level}] ${shown.title}`)
        assert.match(meta(html, 'og:image') ?? '', /^https?:\/\//)
        assert.equal(meta(html, 'og:url'), `http://localhost/levels/${encodeURIComponent(shownChart.name)}`)
    })
    it('previews a level’s watch link like the level', async () => {
        const level = await page(`/levels/${shownChart.name}`)
        const watch = await page(`/levels/${shownChart.name}/watch`)
        assert.equal(watch.status, 200)
        assert.equal(meta(watch.html, 'og:title'), meta(level.html, 'og:title'))
        assert.equal(meta(watch.html, 'og:image'), meta(level.html, 'og:image'))
        assert.equal(meta(watch.html, 'og:url'), `http://localhost/levels/${encodeURIComponent(shownChart.name)}/watch`)
    })
    it('previews a post', async () => {
        const created = await fetch(`${base}/sonolus/posts/create`, {
            method: 'POST',
            headers: { 'sonolus-session': admin, 'content-type': 'application/json' },
            body: JSON.stringify({ values: new URLSearchParams({ type: 'post', title: 'Welcome', body: 'Hello.' }).toString() }),
        })
        assert.equal(created.status, 200)
        const { status, html } = await page('/posts/post-1')
        assert.equal(status, 200)
        assert.equal(meta(html, 'og:title'), 'Welcome')
        assert.equal(meta(html, 'og:description'), 'Admin#admin\nHello.')
    })
    it('previews a player with status 200, name#handle and no image', async () => {
        const { status, html } = await page(`/users/${ADMIN}`)
        assert.equal(status, 200)
        assert.equal(meta(html, 'og:title'), 'Admin#admin')
        assert.equal(meta(html, 'og:image'), undefined)
    })
    it('previews the pack’s skin and the engine', async () => {
        const skin = ((await (await fetch(`${base}/sonolus/skins/list`)).json()) as { items: { name: string; title: string }[] }).items[0]!
        const skinPage = await page(`/skins/${skin.name}`)
        assert.equal(skinPage.status, 200)
        assert.equal(meta(skinPage.html, 'og:title'), skin.title)
        const engine = ((await (await fetch(`${base}/sonolus/engines/list`)).json()) as { items: { name: string; title: string }[] })
            .items[0]!
        const enginePage = await page(`/engines/${engine.name}`)
        assert.equal(meta(enginePage.html, 'og:title'), engine.title)
        assert.match(meta(enginePage.html, 'og:image') ?? '', /^http:\/\/localhost\//)
    })
    it('keeps the generic tags for an unknown level, and for a hidden one even with an admin session', async () => {
        const unknown = await page('/levels/no-such-level')
        assert.equal(unknown.status, 200)
        assert.ok(isGeneric(unknown.html))
        assert.ok(isGeneric((await page(`/levels/${hiddenChart.name}`, admin)).html))
    })
    it('hides a watch link’s level as its own page does', async () => {
        const watch = await page(`/levels/${hiddenChart.name}/watch`)
        assert.equal(watch.status, 200)
        assert.ok(isGeneric(watch.html))
        assert.ok(isGeneric((await page('/levels/no-such-level/watch')).html))
    })
})
