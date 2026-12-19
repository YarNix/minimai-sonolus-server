import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { toEntries } from '../src/catalog/search.js'
import type { ListedReplay } from '../src/db/results.js'
import { bgmKey, coverKey, dataKey } from '../src/files/keys.js'
import { coverSrl, levelDescription, toLevelModel, toPlaylistModel } from '../src/sonolus/levelItem.js'
import { toReplayModel } from '../src/sonolus/replayItem.js'
import { ingestSample } from './support.js'

const { catalog } = await ingestSample()
const entries = toEntries(catalog.songs)
const entry = (title: string, level: string) => entries.find((e) => e.song.title === title && e.chart.level === level)!
// Nothing built: a test that needs a built file says so. (Keys hash the fixtures' modified times, so they change with
// each checkout: a stub that picks files by key would pick different ones on each.)
const deps = { engine: 'minimai', sha1: (_kind: string, _key: string): string | undefined => undefined }

describe('toLevelModel', () => {
    const master = toLevelModel(entry('Plain Song', '11'), { ...deps, sha1: () => 'cover-sha' })

    it('fills the text fields', () => {
        assert.equal(master.title, 'Plain Song')
        assert.equal(master.artists, 'Artist A')
        assert.equal(master.author, 'Master Maker')
        assert.equal(master.rating, 11.4)
        assert.equal(master.engine, 'minimai')
    })
    it('describes release, last update, version, genre, BPM and note counts, then the other names, in Sonolus text keys', () =>
        assert.deepEqual((master.description as string).split('\n'), [
            '#PUBLISHED:#SEPARATOR_COLON:2020-01-01',
            `#UPDATE:#SEPARATOR_COLON:${entry('Plain Song', '11').song.files.maidata.modified.slice(0, 10)}`,
            '#VERSION:#SEPARATOR_COLON:One',
            '#GENRE:#SEPARATOR_COLON:Test Category',
            'BPM: 121',
            // The sample's zetaraku data has no note counts: the chart's own, in brackets.
            '#COMBO:#SEPARATOR_COLON:[4]',
            '##LOCALIZE:{"en":"Tap: [1]","ja":"タップ: [1]"}',
            '##LOCALIZE:{"en":"Hold: [1]","ja":"ホールド: [1]"}',
            '##LOCALIZE:{"en":"Slide: [0]","ja":"スライド: [0]"}',
            '##LOCALIZE:{"en":"Touch: [2]","ja":"タッチ: [2]"}',
            '##LOCALIZE:{"en":"Break: [0]","ja":"ブレイク: [0]"}',
            '',
            '#PREFIX_LIST:Plain',
            '#PREFIX_LIST:PS',
        ]))
    it("shows zetaraku's counts, with the chart's own after a count that differs, in English and Japanese", () => {
        const plain = entry('Plain Song', '11')
        // The chart has a tap, a hold and 2 touches; zetaraku says 2 holds and 1 break.
        const chart = { ...plain.chart, officialNotes: { tap: 0, hold: 2, slide: 0, touch: 0, break: 1 } }
        assert.deepEqual(levelDescription(plain.song, chart).split('\n').slice(5, 11), [
            '#COMBO:#SEPARATOR_COLON:##LOCALIZE:{"en":"3 [actual 4]","ja":"3 [実際 4]"}',
            '##LOCALIZE:{"en":"Tap: 0 [actual 1]","ja":"タップ: 0 [実際 1]"}',
            '##LOCALIZE:{"en":"Hold: 2 [actual 1]","ja":"ホールド: 2 [実際 1]"}',
            '##LOCALIZE:{"en":"Slide: 0","ja":"スライド: 0"}',
            '##LOCALIZE:{"en":"Touch: 0 [actual 2]","ja":"タッチ: 0 [実際 2]"}',
            '##LOCALIZE:{"en":"Break: 1 [actual 0]","ja":"ブレイク: 1 [実際 0]"}',
        ])
    })
    it('puts the romanized title before the other names, and keeps a name starting with # from being read as a key', () => {
        const plain = entry('Plain Song', '11')
        const song = { ...plain.song, romanizedTitle: 'Pureen Songu', communityNames: ['#1 song'] }
        assert.deepEqual(levelDescription(song, plain.chart).split('\n').slice(-3), ['', 'Pureen Songu', '#PREFIX_LIST:##:#1 song'])
    })
    it('tags difficulty, level, type and version, in that order', () =>
        assert.deepEqual(
            master.tags?.map((t) => t.title),
            ['Master', '11', 'STD', 'One'],
        ))
    it("serves an Easy level as Easy, rated by its own level, by its designer, with the chart's own counts", () => {
        const easy = toLevelModel(entry('Plain Song', '1'), deps)
        assert.ok(easy.name.endsWith('-easy'))
        assert.deepEqual(
            easy.tags?.map((t) => t.title),
            ['Easy', '1', 'STD', 'One'],
        )
        assert.equal(easy.rating, 1)
        assert.equal(easy.author, 'Easy Maker')
        assert.ok((easy.description as string).includes('#COMBO:#SEPARATOR_COLON:[2]'))
    })
    it('lists the playlist levels hardest first, Easy last', () => {
        const { song } = entry('Plain Song', '11')
        const playlist = toPlaylistModel({ name: song.songKey, title: song.title, songs: [song] }, deps)
        assert.deepEqual(
            playlist.levels.map((l) => (typeof l === 'string' ? l : l.name).replace(`${song.songKey}-`, '')),
            ['master', 'expert', 'advanced', 'basic', 'easy'],
        )
    })
    it("puts the player's best first, as the game shows it: achievement and rank, DX score and stars, grade", () => {
        const plain = entry('Plain Song', '11') // 4 notes: a DX score of 12 at most
        const tags = (best: { achievementUnits: number; dxScore: number; grade: string }) =>
            toLevelModel(plain, deps, new Map([[plain.chart.name, best]])).tags?.map((t) => t.title)
        assert.deepEqual(tags({ achievementUnits: 1_010_000, dxScore: 12, grade: 'AP_PLUS' }), [
            '101.0000% SSS+',
            '12/12 ✧✧✧✧✧',
            'AP+',
            'Master',
            '11',
            'STD',
            'One',
        ])
        assert.deepEqual(tags({ achievementUnits: 972_500, dxScore: 2, grade: 'NONE' }), [
            '97.2500% S',
            '2/12',
            'Master',
            '11',
            'STD',
            'One',
        ])
    })
    it("names the chart's designer as author, else Unknown (not the song's designer)", () => {
        const plain = entry('Plain Song', '11')
        const undesigned = { ...plain, chart: { ...plain.chart, designer: undefined }, song: { ...plain.song, designer: 'Song Designer' } }
        assert.equal(toLevelModel(undesigned, deps).author, 'Unknown')
    })
    it('tags a DX song with only its Master chart as Master, not Special (Happy Halloween, ChaosBlue)', () => {
        const plain = entry('Plain Song', '11')
        const masterOnly = { ...plain, song: { ...plain.song, type: 'dx' as const, charts: [plain.chart] } }
        assert.equal(toLevelModel(masterOnly, deps).tags?.[0]?.title, 'Master')
    })
    it('keeps the [DX] suffix in the title, beside the type tag', () => {
        const dx = {
            ...entry('Plain Song', '11'),
            song: { ...entry('Plain Song', '11').song, title: 'Plain Song [DX]', type: 'dx' as const },
        }
        assert.equal(toLevelModel(dx, deps).title, 'Plain Song [DX]')
        assert.equal(toLevelModel(dx, deps).tags?.[2]?.title, 'DX')
    })
    it("uses the engine defaults for skin, effect and particle, and the song's background once built", () => {
        for (const use of [master.useSkin, master.useEffect, master.useParticle]) assert.deepEqual(use, { useDefault: true })
        const background = master.useBackground as { useDefault: false; item: { name: string; image: { hash?: string } } }
        assert.equal(background.useDefault, false)
        assert.match(background.item.name, /^background-/)
        assert.equal(background.item.image.hash, 'cover-sha')
    })
    it('keeps the default background until the image and the cover are built, and starts building both', () => {
        const warmed: string[] = []
        const level = toLevelModel(entry('Plain Song', '11'), { ...deps, sha1: () => undefined, warm: (kind) => warmed.push(kind) })
        assert.deepEqual(level.useBackground, { useDefault: true })
        assert.deepEqual(warmed.sort(), ['background_image', 'level_cover'])
    })
    it('uses the pack items given for skin, effect and particle, keeping the default background', () => {
        const level = toLevelModel(entry('Plain Song', '11'), {
            ...deps,
            use: { skin: 'minimai-default', effect: 'minimai-default', particle: 'minimai-default' },
        })
        for (const use of [level.useSkin, level.useEffect, level.useParticle])
            assert.deepEqual(use, { useDefault: false, item: 'minimai-default' })
        assert.deepEqual(level.useBackground, { useDefault: true })
    })
    it('links files by kind and key, each with its hash once built', () => {
        assert.match(master.cover.url ?? '', /^\/files\/level\/cover\/[0-9a-f]{40}$/)
        assert.match(master.bgm.url ?? '', /^\/files\/level\/bgm\/[0-9a-f]{40}$/)
        assert.match(master.data.url ?? '', /^\/files\/level\/data\/[0-9a-f]{40}$/)
        assert.match(master.preview?.url ?? '', /^\/files\/level\/preview\//)
        const built = new Set(['level_bgm', 'level_data'])
        const level = toLevelModel(entry('Plain Song', '11'), { ...deps, sha1: (kind) => (built.has(kind) ? `${kind}-sha` : undefined) })
        assert.deepEqual([level.bgm.hash, level.data.hash, level.preview?.hash], ['level_bgm-sha', 'level_data-sha', undefined])
    })
    it('leaves out the cover hash and the preview when they are unknown', () => {
        const ogg = toLevelModel(entry('おぐ', '3'), { ...deps, sha1: () => undefined })
        assert.equal(ogg.cover.hash, undefined)
        assert.equal(ogg.preview, undefined)
    })
    it('labels an utage chart with its kind and falls back to Unknown for the author', () => {
        const utage = toLevelModel(entry('[協] Shared', '*'), deps)
        assert.deepEqual(
            utage.tags?.map((t) => t.title),
            ['【宴】', '*', 'Utage', 'One'],
        )
        assert.equal(utage.author, 'Unknown')
        assert.equal(utage.rating, 0)
        assert.equal((utage.description as string).split('\n')[0], '#PUBLISHED:#SEPARATOR_COLON:2017-12-05')
    })
})

describe('covers', () => {
    const plain = entry('Plain Song', '11')
    const bare = { ...plain.song, imageName: undefined }
    const zetaraku = { ...bare, imageName: 'z cover.png' }
    const coverCdns = { zetaraku: 'https://z.example/cover' }
    const ours = `/files/level/cover/${coverKey(plain.song)}`
    const unbuilt = { ...deps, coverCdns, sha1: () => undefined }

    it('serves our cover with its hash once built', () =>
        assert.deepEqual(coverSrl(zetaraku, { ...deps, coverCdns, sha1: () => 'h' }), { url: ours, hash: 'h' }))
    it("points at zetaraku's cover until ours is built, and starts building ours", () => {
        const warmed: string[] = []
        assert.deepEqual(coverSrl(zetaraku, { ...unbuilt, warm: (_kind, k) => warmed.push(k) }), {
            url: 'https://z.example/cover/z%20cover.png',
        })
        assert.deepEqual(warmed, [coverKey(plain.song)])
    })
    it("never points at SEGA's host, even for an entry from an older catalog that names SEGA's cover", () =>
        assert.equal(coverSrl({ ...bare, segaImage: 's.png' } as typeof bare, unbuilt).url, ours))
    it('serves ours, built on request, with no outside cover', () => {
        assert.equal(coverSrl(bare, unbuilt).url, ours)
        assert.equal(coverSrl(zetaraku, { ...deps, sha1: () => undefined }).url, ours)
    })
    it("always uses zetaraku's cover when the folder has no bg image", () => {
        const song = { ...zetaraku, files: { ...zetaraku.files, cover: undefined } }
        assert.deepEqual(coverSrl(song, { ...deps, coverCdns }), { url: 'https://z.example/cover/z%20cover.png' })
    })
})

describe('genre names', () => {
    const genreLine = (category: string) => {
        const plain = entry('Plain Song', '11')
        return levelDescription({ ...plain.song, category }, plain.chart).split('\n')[3]
    }
    it('shows the Japanese category to Japanese players and the international name to everyone else', () =>
        assert.equal(genreLine('POPS＆アニメ'), '#GENRE:#SEPARATOR_COLON:##LOCALIZE:{"en":"POPS＆ANIME","ja":"POPS＆アニメ"}'))
    it('keeps a category the international version does not rename as it is', () =>
        assert.equal(genreLine('東方Project'), '#GENRE:#SEPARATOR_COLON:東方Project'))
})

describe('toPlaylistModel', () => {
    const song = entry('Plain Song', '11').song
    const playlist = toPlaylistModel({ name: song.songKey, title: song.title, songs: [song] }, deps)

    it('lists the levels from the hardest down', () => {
        assert.deepEqual(
            playlist.levels.map((l) => (typeof l === 'string' ? l : l.tags?.[1]?.title)),
            ['11', '8+', '5', '2', '1'],
        )
    })
    it('names it by song key and shows the song', () => {
        assert.equal(playlist.name, song.songKey)
        assert.equal(playlist.title, 'Plain Song')
        assert.equal(playlist.subtitle, 'Artist A')
        assert.deepEqual(
            playlist.tags?.map((t) => t.title),
            ['STD', 'One'],
        )
        assert.deepEqual(playlist.thumbnail, coverSrl(song, deps))
    })
})

describe('replay items', () => {
    it('play on the level data the replay was played on, not the data served now', () => {
        const plain = entry('Plain Song', '11')
        const replay: ListedReplay = {
            id: 7,
            playerId: 'p',
            playerName: 'Player',
            playerHandle: '1234',
            levelName: plain.chart.name,
            levelDataKey: 'a'.repeat(40),
            levelDataHash: 'b'.repeat(40),
            dataKey: 'c'.repeat(40),
            dataHash: 'd'.repeat(40),
            configurationKey: 'e'.repeat(40),
            configurationHash: 'f'.repeat(40),
            bucketObjects: {},
            accepted: false,
            createdAt: new Date(0),
        }
        const item = toReplayModel(replay, plain, deps)
        const level = item.level as { name: string; data: { url?: string; hash?: string } }
        assert.equal(level.name, plain.chart.name)
        assert.deepEqual(level.data, { url: `/files/level/data/${'a'.repeat(40)}`, hash: 'b'.repeat(40) })
        assert.notEqual(toLevelModel(plain, deps).data.url, level.data.url)
        // Files copied to the bucket are downloaded from there; the others from here.
        const bucketUrl = (object: string) => `https://files.example/${object}`
        const copied = toReplayModel(
            { ...replay, bucketObjects: { data: `replay/data/${'c'.repeat(40)}`, levelData: `level/data/${'a'.repeat(40)}` } },
            plain,
            { ...deps, bucketUrl },
        )
        assert.deepEqual(
            [copied.data.url, copied.configuration.url, (copied.level as { data: { url?: string } }).data.url],
            [
                `https://files.example/replay/data/${'c'.repeat(40)}`,
                `/files/replay/configuration/${'e'.repeat(40)}`,
                `https://files.example/level/data/${'a'.repeat(40)}`,
            ],
        )
    })
})

describe('file addresses', () => {
    const bucketUrl = (object: string) => `https://files.example/${object}`
    it("give a file's copy in the bucket once it has one, and keep the hash", () => {
        const plain = entry('Plain Song', '11')
        const copied = new Set([`level/bgm/${bgmKey(plain.song)}`, `level/data/${dataKey(plain.song, plain.chart)}`])
        const bucketObject = (kind: string, key: string) => [...copied].find((o) => o === `${kind.replace('_', '/')}/${key}`)
        const level = toLevelModel(plain, { ...deps, bucketObject, bucketUrl })
        assert.equal(level.bgm.url, `https://files.example/level/bgm/${bgmKey(plain.song)}`)
        assert.equal(level.data.url, `https://files.example/level/data/${dataKey(plain.song, plain.chart)}`)
        assert.equal(level.data.hash, toLevelModel(plain, deps).data.hash)
        assert.equal(level.preview?.url, toLevelModel(plain, deps).preview?.url, 'not copied: served here')
    })
    it('stay here without a bucket, even for a file recorded as copied', () => {
        const plain = entry('Plain Song', '11')
        const level = toLevelModel(plain, { ...deps, bucketObject: () => 'level/bgm/x' })
        assert.match(level.bgm.url ?? '', /^\/files\/level\/bgm\//)
    })
})
