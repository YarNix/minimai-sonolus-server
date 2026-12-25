import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { packPath as freePackPath } from '@sonolus/free-pack'
import { Type } from 'typebox'
import { Value } from 'typebox/value'

import { createAdminRouter } from '../src/admin/http.js'
import { Jobs } from '../src/admin/jobs.js'
import { Maintenance } from '../src/admin/maintenance.js'
import { createBuilders } from '../src/files/builders.js'
import { createApp } from '../src/sonolus/server.js'
import { FIXTURES, copyPack, ingestSample, listenDuringSuite } from './support.js'

/** What /sonolus/info answers (Sonolus's ServerInfo), whatever the server is called. */
const SERVER_INFO = Type.Object({
    title: Type.String({ minLength: 1 }),
    buttons: Type.Array(Type.Object({ type: Type.String() })),
    configuration: Type.Object({ options: Type.Array(Type.Unknown()) }),
})
const assertServerInfo = (info: unknown) => assert.ok(Value.Check(SERVER_INFO, info), `not a server info: ${JSON.stringify(info)}`)

/** The backgrounds the server loads: the test pack's, then free-pack's of other names. */
const packBackgrounds = [
    ...new Set(
        [join(FIXTURES, 'pack'), freePackPath].flatMap((dir) =>
            (JSON.parse(readFileSync(join(dir, 'db.json'), 'utf8')) as { backgrounds: { name: string }[] }).backgrounds.map((b) => b.name),
        ),
    ),
].sort()

type Item = {
    name: string
    title: string
    rating: number
    tags: { title: unknown }[]
    cover: { url: string; hash?: string }
    data: { url: string }
    bgm: { url: string }
    preview?: { url: string }
}
type List = { pageCount: number; cursor?: string; items: Item[] }

describe('Sonolus server over the sample catalog', async () => {
    const { catalog, store, sources } = await ingestSample()
    const builders = createBuilders(sources, async (text, inote) => Buffer.from(`level:${inote}:${text.length}`))
    const errorResponses: string[] = []
    const { app } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders,
        shuffleSeed: () => 7,
        onErrorResponse: (line) => errorResponses.push(line),
    })
    const base = listenDuringSuite(app)
    const json = async <T>(path: string) => (await fetch(`${base()}${path}`)).json() as Promise<T>
    const list = (query = '') => json<List>(`/sonolus/levels/list${query}`)

    it('answers the server info', async () => {
        assertServerInfo(await json('/sonolus/info'))
    })

    it('serves a robots.txt that allows the front page and the posts, engines, resources and players only, and no AI training', async () => {
        const res = await fetch(`${base()}/robots.txt`)
        assert.equal(res.status, 200)
        assert.match(res.headers.get('content-type') ?? '', /^text\/plain/)
        assert.deepEqual((await res.text()).split('\n'), [
            'User-agent: *',
            'Content-Signal: search=yes, ai-train=no',
            'Allow: /$',
            'Allow: /posts/',
            'Allow: /engines/',
            'Allow: /skins/',
            'Allow: /particles/',
            'Allow: /effects/',
            'Allow: /backgrounds/',
            'Allow: /users/',
            'Disallow: /',
            '',
        ])
    })

    it('lists every available chart on one page', async () => {
        const page = await list()
        assert.equal(page.items.length, 11)
        assert.equal(page.pageCount, 1)
    })

    it('searches with the form and with the quick search', async () => {
        assert.equal((await list('?type=search&keywords=ogu')).items.length, 2)
        assert.equal((await list('?type=quick&keywords=plain')).items.length, 5)
    })

    it('sorts and filters by the form options', async () => {
        assert.equal((await list('?type=search&sort=levelHigh')).items[0]?.rating, 12)
        assert.equal((await list('?type=search&difficulty=master')).items.length, 1)
        assert.deepEqual(
            (await list('?type=search&levelFrom=10')).items.map((i) => i.rating).sort((a, b) => a - b),
            [11.4, 12],
        )
    })

    it('falls back to defaults for a bad option', async () => assert.equal((await list('?type=search&sort=nonsense')).items.length, 11))

    type Section = { title: string; icon?: string; items: Item[]; searchValues?: string }
    const searchOf = (section: Section | undefined) => Object.fromEntries(new URLSearchParams(section?.searchValues ?? ''))
    const level = (title: string, tag: string) => `${title} ${tag}`
    const levels = (section: Section | undefined) => section?.items.map((i) => level(i.title, String(i.tags[1]?.title))) ?? []

    it('shows Random (five songs, each at its hardest), Newest (the versions the rating counts new, never utage) and Oldest (the others)', async () => {
        const info = await json<{ sections: Section[] }>('/sonolus/levels/info')
        assert.deepEqual(
            info.sections.map((s) => s.title),
            ['#RANDOM', '#NEWEST', '#OLDEST'],
        )
        const [random, newest, oldest] = info.sections
        assert.equal(random!.items.length, 5)
        assert.equal(new Set(random!.items.map((i) => i.title + i.rating)).size, 5)
        assert.ok(levels(random).includes(level('Plain Song', '11')), 'Plain Song at its Master')
        assert.deepEqual(searchOf(random), { type: 'search', random: '1' })
        assert.equal(random!.icon, 'shuffle')
        // Two+ also has an utage chart ([協] Shared), which Newest leaves out.
        assert.deepEqual(levels(newest), [level('おぐ', '6')])
        assert.deepEqual(searchOf(newest), { type: 'newest' })
        const linked = await list(`?${newest!.searchValues}`)
        assert.deepEqual(
            linked.items.map((i) => level(i.title, String(i.tags[1]?.title))),
            [level('おぐ', '6')],
            'the link lists all of them, each song at its hardest',
        )
        // The sample has no CiRCLE, so only its current version (Two+) is new; the older songs are Oldest, utage aside.
        assert.ok(levels(oldest).includes(level('Plain Song', '11')), 'Plain Song at its Master')
        assert.ok(!oldest!.items.some((i) => i.title === 'おぐ' || i.title.startsWith('[')), 'no new song, no utage')
        assert.deepEqual(searchOf(oldest), { type: 'oldest' })
        const linkedOld = await list(`?${oldest!.searchValues}`)
        assert.deepEqual(
            linkedOld.items.map((i) => i.name).sort(),
            oldest!.items.map((i) => i.name).sort(),
            'the link lists all of them (the sample has fewer than a section holds)',
        )
    })

    it('shows the related levels on level details', async () => {
        const plainMaster = (await list('?type=search&difficulty=master')).items[0]!
        const details = await json<{ sections: Section[] }>(`/sonolus/levels/${plainMaster.name}`)
        assert.deepEqual(
            details.sections.map((s) => s.title),
            ['#OTHER_DIFFICULTIES', '#RANDOM'],
        )
        assert.deepEqual(levels(details.sections[0]), [
            level('Plain Song', '8+'),
            level('Plain Song', '5'),
            level('Plain Song', '2'),
            level('Plain Song', '1'),
        ])
        const random = details.sections[1]!
        assert.equal(random.icon, 'shuffle')
        assert.equal(random.items.length, 4, 'every other song once (the sample has five)')
        assert.ok(random.items.length > 0 && !random.items.some((i) => i.title === 'Plain Song'), 'never the song itself')

        const shared = (await list('?type=search&chartType=utage')).items[0]!
        const utage = await json<{ sections: Section[] }>(`/sonolus/levels/${shared.name}`)
        assert.equal(utage.sections[0]?.title, '#OTHER_DIFFICULTIES', "an utage chart's variants")
        assert.deepEqual(
            utage.sections[0]?.items.map((i) => i.title),
            ['[協] Shared'],
        )
        assert.notEqual(utage.sections[0]?.items[0]?.name, shared.name)
    })

    it('shows Random, Newest and Oldest playlists, and a Random section on playlist details', async () => {
        const info = await json<{ sections: Section[] }>('/sonolus/playlists/info')
        assert.deepEqual(
            info.sections.map((s) => [s.title, s.icon]),
            [
                ['#RANDOM', 'shuffle'],
                ['#NEWEST', undefined],
                ['#OLDEST', undefined],
            ],
        )
        const [random, newest, oldest] = info.sections
        assert.ok(oldest!.items.some((i) => i.title === 'Plain Song'))
        assert.ok(!oldest!.items.some((i) => i.title === 'おぐ' || i.title.startsWith('[')), 'no new song, no utage')
        assert.deepEqual(searchOf(oldest), { type: 'oldest' })
        assert.equal(new Set(random!.items.map((i) => i.name)).size, random!.items.length)
        assert.deepEqual(
            newest!.items.map((i) => i.title),
            ['おぐ'],
        )
        assert.deepEqual(searchOf(newest), { type: 'newest' })
        const linked = await json<List>(`/sonolus/playlists/list?${newest!.searchValues}`)
        assert.deepEqual(
            linked.items.map((i) => i.title),
            ['おぐ'],
        )
        const song = newest!.items[0]!
        const details = await json<{ sections: Section[] }>(`/sonolus/playlists/${song.name}`)
        assert.deepEqual(
            details.sections.map((s) => [s.title, s.icon]),
            [['#RANDOM', 'shuffle']],
        )
        assert.ok(!details.sections[0]!.items.some((i) => i.name === song.name), 'never the song itself')
    })

    it('shows level details and answers 404 for an unknown level', async () => {
        const first = (await list()).items[0]!
        const details = await json<{ item: Item; leaderboards: unknown[] }>(`/sonolus/levels/${first.name}`)
        assert.equal(details.item.name, first.name)
        assert.deepEqual(details.leaderboards, [])
        assert.equal((await fetch(`${base()}/sonolus/levels/nope`)).status, 404)
        assert.match(errorResponses.at(-1) ?? '', /^404 GET \/sonolus\/levels\/nope \(\d+ ms\)$/, 'logged')
    })

    it('serves the files an item links to, building them on first request', async () => {
        const plainMaster = (await list('?type=search&difficulty=master')).items[0]!
        const cover = await fetch(`${base()}${plainMaster.cover.url}`)
        assert.equal(cover.status, 200)
        assert.equal(cover.headers.get('content-type'), 'image/jpeg')
        const data = await fetch(`${base()}${plainMaster.data.url}`)
        assert.match(await data.text(), /^level:5:/)
        assert.equal((await fetch(`${base()}${plainMaster.bgm.url}`)).headers.get('content-type'), 'audio/mpeg')
    })

    it('adds the cover hash to items once the cover is built', async () => {
        const item = (await list('?type=search&difficulty=master')).items[0]!
        assert.match(item.cover.hash ?? '', /^[0-9a-f]{40}$/)
    })

    it('lists each song as a playlist of its levels, hardest first; utage songs of one title share one', async () => {
        const playlists = await json<{ items: { name: string; title: string; levels: Item[] }[] }>('/sonolus/playlists/list')
        assert.equal(playlists.items.length, 4)
        assert.equal(playlists.items.find((p) => p.title === '[協] Shared')?.levels.length, 2, 'the two [協] Shared songs')
        const plain = playlists.items.find((p) => p.levels[0]?.title === 'Plain Song')!
        assert.deepEqual(
            plain.levels.map((l) => l.rating),
            [11.4, 8.7, 5, 2, 1],
        )
        const details = await json<{ item: { name: string; levels: Item[] } }>(`/sonolus/playlists/${encodeURIComponent(plain.name)}`)
        assert.equal(details.item.levels.length, 5)
        assert.equal((await fetch(`${base()}/sonolus/playlists/nope`)).status, 404)
    })

    it('searches playlists with the level form, ranking a song by its best matching level', async () => {
        const high = await json<{ items: { levels: Item[] }[] }>('/sonolus/playlists/list?type=search&sort=levelHigh')
        assert.deepEqual(
            high.items.slice(0, 2).map((p) => p.levels[0]!.title),
            ['[協] Shared', 'Plain Song'],
        )
        const ogu = await json<{ items: unknown[] }>('/sonolus/playlists/list?type=quick&keywords=ogu')
        assert.equal(ogu.items.length, 1)
    })

    it('offers the filters with the values the catalog has', async () => {
        type Option = { query: string; type: string; values?: { name: string; title: string }[] }
        const info = await json<{ searches: { type: string; options: Option[] }[] }>('/sonolus/levels/info')
        const options = info.searches[0]!.options
        assert.deepEqual(
            options.map((o) => o.query),
            [
                'keywords',
                'random',
                'sort',
                'artist',
                'designer',
                'category',
                'version',
                'chartType',
                'difficulty',
                'level',
                'levelFrom',
                'levelTo',
                'bpmFrom',
                'bpmTo',
                'region',
            ],
        )
        const values = (query: string) => options.find((o) => o.query === query)!.values!.map((v) => v.name)
        assert.deepEqual(values('level'), ['lv1', 'lv2', 'lv3', 'lv4', 'lv5', 'lv6', 'lv7', 'lv8+', 'lv11', 'lv12?', 'lv*'])
        assert.deepEqual(values('version'), ['One', 'Two+'])
        assert.deepEqual(values('difficulty'), ['easy', 'basic', 'advanced', 'expert', 'master', '【協】', '【宴】'])
        type Form = { type: string; title: string; options: { name: string }[] }
        const forms = (await json<{ searches: Form[] }>('/sonolus/levels/info')).searches
        assert.deepEqual(
            forms.map((s) => [s.type, s.title]),
            [
                ['search', '#ADVANCED'],
                ['newest', '#NEWEST'],
                ['oldest', '#OLDEST'],
            ],
            'in Sonolus text keys',
        )
        assert.equal((forms[0] as Form & { icon?: string }).icon, 'advanced')
        assert.deepEqual(
            forms[0]!.options.slice(0, 3).map((o) => o.name),
            ['#KEYWORDS', '#RANDOM', '#SORT'],
        )
        const playlistInfo = await json<{ searches: { options: Option[] }[] }>('/sonolus/playlists/info')
        assert.equal(playlistInfo.searches[0]!.options.length, options.length)
    })

    it('reads several values of a multi option and keeps a shuffle across pages', async () => {
        assert.equal((await list('?type=search&difficulty=master,expert')).items.length, 2)
        assert.equal((await list(`?type=search&chartType=dx&level=${encodeURIComponent('lv3,lv6')}`)).items.length, 2)
        const shuffled = (await list('?type=search&random=1')).items.map((i) => i.name)
        assert.deepEqual(
            (await list('?type=search&random=1')).items.map((i) => i.name),
            shuffled,
        )
        assert.notDeepEqual(
            shuffled,
            (await list('?type=search&sort=newest')).items.map((i) => i.name),
        )
    })

    it('pages a random search by a cursor that keeps its shuffle, levels and playlists alike', async () => {
        const first = await list('?type=search&random=1')
        assert.equal(first.pageCount, -1, 'cursor pagination')
        assert.equal(first.cursor, undefined, 'the sample fits on one page')
        const names = (l: { items: { name: string }[] }) => l.items.map((i) => i.name)
        // The seed comes from the cursor, not the server's: 8 gives another order than the server's 7.
        const fromEight = await list('?type=search&random=1&cursor=8.0')
        assert.notDeepEqual(names(fromEight), names(first))
        assert.deepEqual(names(await list('?type=search&random=1&cursor=8.2')), names(fromEight).slice(2))
        // One that isn't ours starts a shuffle of the server's.
        assert.deepEqual(names(await list('?type=search&random=1&cursor=nonsense')), names(first))
        const playlists = (query: string) => json<List>(`/sonolus/playlists/list${query}`)
        const firstSongs = await playlists('?type=search&random=1')
        assert.equal(firstSongs.pageCount, -1)
        assert.deepEqual(names(await playlists('?type=search&random=1&cursor=7.1')), names(firstSongs).slice(1))
        // A sorted search keeps numbered pages.
        assert.equal((await list('?type=search&sort=newest')).pageCount, 1)
    })

    it('answers 502 for files that need ffmpeg, which is not wired yet', async () => {
        const ogg = (await list('?type=search&keywords=ogu')).items[0]!
        assert.equal((await fetch(`${base()}${ogg.bgm.url}`)).status, 502)
        const plain = (await list('?type=search&difficulty=master')).items[0]!
        assert.equal((await fetch(`${base()}${plain.preview!.url}`)).status, 502)
    })
})

describe('song backgrounds', async () => {
    const { catalog, store, sources } = await ingestSample()
    const builders = createBuilders(sources, async () => Buffer.from('level'), {
        thumbnail: async (image) => Buffer.concat([Buffer.from('thumb:'), image]),
        background: async (image) => Buffer.concat([Buffer.from('bg:'), image]),
    })
    const { app } = createApp({ config: { address: 'http://localhost', packDir: await copyPack() }, catalog, store, builders })
    const base = listenDuringSuite(app)
    const get = (path: string) => fetch(`${base()}${path}`)
    type Srl = { url: string; hash?: string }
    type Background = {
        name: string
        title: string
        subtitle: string
        author: string
        thumbnail: Srl
        data: Srl
        image: Srl
        configuration: Srl
    }
    type Level = { useBackground: { useDefault: boolean; item?: Background } }
    const song = catalog.songs.find((s) => s.title === 'Plain Song')!
    const level = async () => ((await (await get(`/sonolus/levels/${song.charts[0]!.name}`)).json()) as { item: Level }).item

    it('uses the default background until the image and the cover are built, and builds them', async () => {
        assert.deepEqual((await level()).useBackground, { useDefault: true })
        let background: Background | undefined
        for (let i = 0; i < 200 && !background; i++) {
            await new Promise((r) => setTimeout(r, 10))
            background = (await level()).useBackground.item
        }
        assert.ok(background, 'built in the background')
    })
    it("carries the song's background: named for the song, its title, artist and designer, every file with its hash", async () => {
        const background = (await level()).useBackground.item!
        assert.deepEqual(
            [background.name, background.title, background.subtitle, background.author],
            [`background-${song.songKey}`, song.title, song.artist, song.designer ?? 'Unknown'],
        )
        assert.match(background.image.url, /^\/files\/background\/image\/[0-9a-f]{40}$/)
        assert.match(background.thumbnail.url, /^\/files\/level\/cover\/[0-9a-f]{40}$/)
        for (const srl of [background.thumbnail, background.data, background.image, background.configuration]) {
            const body = Buffer.from(await (await get(srl.url)).arrayBuffer())
            assert.equal(createHash('sha1').update(body).digest('hex'), srl.hash, srl.url)
        }
    })
    it("answers a song background's details once built, and the pack's backgrounds as before", async () => {
        const details = (await (await get(`/sonolus/backgrounds/background-${song.songKey}`)).json()) as { item: Background }
        assert.equal(details.item.name, `background-${song.songKey}`)
        assert.equal((await get('/sonolus/backgrounds/background-nope')).status, 404)
        assert.equal((await get(`/sonolus/backgrounds/${packBackgrounds[0]}`)).status, 200)
    })
    it("lists only the pack's backgrounds", async () => {
        const list = (await (await get('/sonolus/backgrounds/list')).json()) as { items: { name: string }[] }
        assert.deepEqual(list.items.map((b) => b.name).sort(), packBackgrounds)
    })
})

describe('a web UI built while the server runs', async () => {
    const webDir = await mkdtemp(join(tmpdir(), 'web-later-'))
    const { catalog, store, sources } = await ingestSample()
    const builders = createBuilders(sources, async (text, inote) => Buffer.from(`level:${inote}:${text.length}`))
    const { app } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders,
        share: { mode: 'spa', publicPath: webDir },
    })
    const base = listenDuringSuite(app)

    it('is served once its index.html is there, without a restart (the first build, after a deploy started the server)', async () => {
        const before = await fetch(`${base()}/`)
        assert.equal(before.status, 404)
        const unbuilt = await before.text()
        assert.doesNotMatch(unbuilt, /<title>later<\/title>/)
        assert.doesNotMatch(unbuilt, /ENOENT|index\.html/, 'a plain 404, not a failure to send a missing file')
        assertServerInfo(await (await fetch(`${base()}/sonolus/info`)).json())
        await writeFile(join(webDir, 'index.html'), '<!doctype html><title>later</title>')
        const after = await fetch(`${base()}/levels/anything`)
        assert.equal(after.status, 200)
        assert.match(await after.text(), /<title>later<\/title>/)
    })
})

describe('the web UI', async () => {
    const webDir = await mkdtemp(join(tmpdir(), 'web-'))
    await writeFile(join(webDir, 'index.html'), '<!doctype html><title>web</title>')
    await writeFile(join(webDir, 'favicon.ico'), 'icon')
    const { catalog, store, sources } = await ingestSample()
    const builders = createBuilders(sources, async (text, inote) => Buffer.from(`level:${inote}:${text.length}`))
    const { app } = createApp({
        config: { address: 'http://localhost', packDir: await copyPack() },
        catalog,
        store,
        builders,
        share: { mode: 'spa', publicPath: webDir },
        adminRoutes: createAdminRouter('secret', {
            maintenance: new Maintenance(() => []),
            jobs: new Jobs(),
            reloadCatalog: async () => 0,
        }),
    })
    const base = listenDuringSuite(app)
    const get = (path: string) => fetch(`${base()}${path}`)

    it('leaves the /admin routes to the server', async () => {
        const res = await fetch(`${base()}/admin/drain`, { method: 'POST', headers: { authorization: 'Bearer secret' } })
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), { drained: true, waiting: [] })
    })

    it('serves its page at / and its item pages, and its files', async () => {
        for (const path of ['/', '/levels/anything', '/playlists/list']) {
            const res = await get(path)
            assert.equal(res.status, 200, path)
            assert.match(await res.text(), /<title>web<\/title>/, path)
        }
        assert.equal(await (await get('/favicon.ico')).text(), 'icon')
    })

    it('leaves the API, the files and robots.txt to the server', async () => {
        assertServerInfo(await (await get('/sonolus/info')).json())
        assert.match(await (await get('/robots.txt')).text(), /^User-agent: \*/)
        const missingFile = await get(`/files/level/data/${'0'.repeat(40)}`)
        assert.equal(missingFile.status, 404)
        assert.doesNotMatch(await missingFile.text(), /<title>web<\/title>/)
    })

    it('answers an unknown path with its page as a 404', async () => {
        const res = await get('/.env')
        assert.equal(res.status, 404)
        assert.match(await res.text(), /<title>web<\/title>/)
    })
})
