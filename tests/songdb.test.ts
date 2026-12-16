import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import type { ZetarakuSheet, ZetarakuSong } from '../src/catalog/zetaraku.js'
import { type DriveFile, type DriveTree, FolderDriveSource } from '../src/drive/source.js'
import { ALIAS_TITLES, buildSongDb, listSongFolders, parseAliases } from '../src/songdb/build.js'
import { matchFolders, type SongFolder } from '../src/songdb/match.js'
import { refreshSongData } from '../src/songdb/refresh.js'
import { nameKey, parseFolderName, parseUtageEntry } from '../src/songdb/names.js'

const sheet = (type: ZetarakuSheet['type'], difficulty: string, level: string, noteDesigner: string | null = null): ZetarakuSheet => ({
    type,
    difficulty,
    level,
    internalLevel: null,
    internalLevelValue: 0,
    noteDesigner,
})
const song = (songId: string, sheets: ZetarakuSheet[], extra: Partial<ZetarakuSong> = {}): ZetarakuSong => ({
    songId,
    title: songId,
    category: 'Category A',
    bpm: 120,
    version: 'Version 1',
    sheets,
    ...extra,
})
const utage = (songId: string, kind: string, level = '13?', comment: string | null = null) =>
    song(songId, [sheet('utage', `【${kind}】`, level)], { category: '宴会場', comment })
let ids = 0
const folder = (name: string): SongFolder => ({ id: `f${++ids}`, name, version: '01. test' })
const pairsOf = (
    folders: SongFolder[],
    songs: ZetarakuSong[],
    overrides: Record<string, string> = {},
    folds: Record<string, string> = {},
) => {
    const { pairs, report } = matchFolders(folders, songs, overrides, folds)
    return {
        map: Object.fromEntries(pairs.map((p) => [p.folder.name, p.song.songId])),
        how: Object.fromEntries(pairs.map((p) => [p.folder.name, p.how])),
        report,
    }
}

describe('names', () => {
    it('compares names without case, width or punctuation, folding Greek lookalikes', () => {
        assert.equal(nameKey('Re_Unknown X'), nameKey('Re:Unknown X'))
        assert.equal(nameKey('ボックスワンターバ～ン'), nameKey('ボックスワンターバ〜ン'))
        assert.equal(nameKey('KHYMEXA'), nameKey('KHYMΞXΛ'))
        assert.notEqual(nameKey('∀'), '')
    })
    it('reads type, kind, number and variant tags off folder names', () => {
        assert.deepEqual(parseFolderName('Oshama Scramble! [DX]'), {
            name: 'Oshama Scramble! [DX]',
            plain: 'Oshama Scramble!',
            key: 'oshamascramble',
            type: 'dx',
        })
        assert.deepEqual(parseFolderName('[宴 NO.3] Garakuta Doll Play').utage, {
            key: 'garakutadollplay',
            kind: '宴',
            ordinal: 3,
            variants: [],
        })
        assert.deepEqual(parseFolderName('[協] 青春コンプレックス [1P] [EASY]').utage?.variants, ['1P', 'EASY'])
        assert.equal(parseFolderName('【東方ニコカラ】秘神マターラ').utage, undefined)
    })
    it("reads zetaraku's utage entries, keeping a song's own parenthesis", () => {
        assert.deepEqual(parseUtageEntry('(宴) Garakuta Doll Play (3)', '【宴】'), {
            key: 'garakutadollplay',
            kind: '宴',
            ordinal: 3,
            variant: undefined,
        })
        assert.equal(parseUtageEntry('(宴) Wonderland Wars オープニング (EXPERT)', '【宴】').ordinal, 4)
        assert.equal(parseUtageEntry('[協]青春コンプレックス（入門編）', '【協】').variant, 'EASY')
        assert.equal(parseUtageEntry('(宴) Oshama Scramble! (Cranky Remix)', '【宴】').key, nameKey('Oshama Scramble! (Cranky Remix)'))
    })
})

describe('matching normal songs', () => {
    const songs = [
        song('TRUST', [sheet('std', 'basic', '3')]),
        song('Trust', [sheet('std', 'basic', '4')]),
        song('Link', [sheet('std', 'basic', '5')]),
        song('Link (2)', [sheet('std', 'basic', '6')], { title: 'Link' }),
        song('Re:Unknown X', [sheet('dx', 'basic', '7')]),
        song('Oshama Scramble!', [sheet('std', 'basic', '8'), sheet('dx', 'basic', '9')]),
    ]
    const { map, report } = pairsOf(
        ['TRUST', 'Link', 'Link (2)', 'Re_Unknown X', 'Oshama Scramble!', 'Oshama Scramble! [DX]', 'Nowhere'].map(folder),
        songs,
    )
    it('takes an exact name before a loose one, and songId before title', () => {
        assert.equal(map.TRUST, 'TRUST')
        assert.equal(map.Link, 'Link')
        assert.equal(map['Link (2)'], 'Link (2)')
    })
    it('pairs a loose name and both type folders of a song', () => {
        assert.equal(map['Re_Unknown X'], 'Re:Unknown X')
        assert.equal(map['Oshama Scramble! [DX]'], 'Oshama Scramble!')
    })
    it('reports a folder with no song', () =>
        assert.deepEqual(report.unmatchedFolders, [{ name: 'Nowhere', version: '01. test', reason: 'no zetaraku song of that name' }]))
})

describe('matching utage charts', () => {
    const songs = [
        utage('(宴) Love You', '協', '*'),
        utage('[協]Love You', '協', '12?'),
        utage('(宴) LANCE', '覚', '*'),
        utage('[奏]アカツキアライヴァル', '奏'),
        utage('(宴) Garakuta Doll Play (1)', '宴', '*', 'Jackの現代風アレンジ版'),
        utage('[J]Garakuta Doll Play', 'J', '14?', 'Jackの現代風アレンジ版'),
        utage('(宴) 時空を超えて久しぶり！', '蛸', '*'),
        utage('[蛸]時空を超えて久しぶり！', '蛸', '12+?'),
        utage('(宴) 全世界共通 (1)', '宴', '*'),
        utage('(宴) 全世界共通 (2)', '宴', '*'),
    ]
    const folders = [
        folder('[協] Love You'),
        folder('[覚] LANCE'),
        folder('[協] アカツキアライヴァル [1P]'),
        folder('[協] アカツキアライヴァル [2P]'),
        folder('[宴 NO.1] Garakuta Doll Play'),
        { ...folder('[蛸] 時空を超えて久しぶり！'), version: '26. CiRCLE' },
        { ...folder('[蛸] 時空を超えて久しぶり！'), version: '03. GreeN' },
        folder('[宴] 全世界共通'),
        folder('[X]'),
    ]
    const overrides = {
        '[宴 NO.1] Garakuta Doll Play': '(宴) Garakuta Doll Play (1)',
        '03. GreeN/[蛸] 時空を超えて久しぶり！': '(宴) 時空を超えて久しぶり！',
    }
    const folds = { '(宴) Garakuta Doll Play (1)': '[J]Garakuta Doll Play' }
    const { pairs, report } = matchFolders(folders, [...songs, song('[X]', [sheet('std', 'basic', '5')])], overrides, folds)
    const of = (name: string, version = '01. test') => pairs.find((p) => p.folder.name === name && p.folder.version === version)

    it('pairs by kind and title, before the title alone', () => {
        assert.equal(of('[協] Love You')?.song.songId, '[協]Love You')
        assert.equal(of('[協] Love You')?.how, 'name')
    })
    it("pairs by title alone when it is the title's only entry, whatever the kind", () => {
        assert.equal(of('[覚] LANCE')?.song.songId, '(宴) LANCE')
        assert.equal(of('[覚] LANCE')?.how, 'title')
    })
    it("pairs both players' folders with one chart", () => {
        assert.equal(of('[協] アカツキアライヴァル [1P]')?.song.songId, '[奏]アカツキアライヴァル')
        assert.equal(of('[協] アカツキアライヴァル [2P]')?.song.songId, '[奏]アカツキアライヴァル')
    })
    it('pairs a folder by its override, then folds a removed entry into its current one', () =>
        assert.equal(of('[宴 NO.1] Garakuta Doll Play')?.song.songId, '[J]Garakuta Doll Play'))
    it('tells two folders of one name apart by version folder, keeping both', () => {
        assert.equal(of('[蛸] 時空を超えて久しぶり！', '26. CiRCLE')?.song.songId, '[蛸]時空を超えて久しぶり！')
        assert.equal(of('[蛸] 時空を超えて久しぶり！', '03. GreeN')?.song.songId, '(宴) 時空を超えて久しぶり！')
        assert.deepEqual(report.duplicates, [])
    })
    it('treats a bracketed song title as a song', () => assert.equal(of('[X]')?.song.songId, '[X]'))
    it('reports a folder it cannot tell, and the entries left without a folder', () => {
        assert.match(report.unmatchedFolders.find((f) => f.name === '[宴] 全世界共通')!.reason, /several utage entries/)
        assert.deepEqual(
            report.unpairedUtage.map((u) => u.songId),
            ['(宴) Love You', '(宴) 全世界共通 (1)', '(宴) 全世界共通 (2)'],
        )
        assert.ok(report.unpairedUtage.every((u) => u.removed))
    })
    it('reports folds that no longer apply', () => {
        const stale = matchFolders(
            [folder('[協] Love You')],
            songs,
            {},
            { '(宴) LANCE': '[協]Love You', '(宴) Love You': '[協]Love You', Gone: '[J]Garakuta Doll Play' },
        )
        assert.deepEqual(
            stale.report.staleOverrides.map((o) => o.reason),
            ['no folder is paired with it', 'no folder is paired with it', 'no folder is paired with it'],
        )
    })
})

describe('overrides and duplicates', () => {
    const songs = [song('アンバークロニクル', [sheet('std', 'basic', '9')]), song('Same', [sheet('std', 'basic', '1')])]
    const folders = [folder('アンバークロニカル'), folder('Same'), { ...folder('Same'), version: '02. later' }]
    const overrides = { アンバークロニカル: 'アンバークロニクル', Same: 'Same', Gone: 'Same', 'Same ': 'Nothing' }
    const { map, report } = pairsOf(folders, songs, overrides)
    it('pairs a folder by its override', () => assert.equal(map['アンバークロニカル'], 'アンバークロニクル'))
    it('reports overrides that are no longer needed or point nowhere', () => {
        const reasons = Object.fromEntries(report.staleOverrides.map((o) => [o.name, o.reason]))
        assert.equal(reasons.Same, 'the matcher pairs it by itself')
        assert.equal(reasons.Gone, 'no folder of that name')
        assert.equal(reasons['アンバークロニカル'], undefined)
    })
    it('keeps the first of two identical folders', () => assert.deepEqual(report.duplicates, [{ name: 'Same', version: '02. later' }]))
})

describe('buildSongDb', async () => {
    const songs = [
        song(
            'Oshama Scramble!',
            [
                sheet('std', 'basic', '4', '-'),
                sheet('std', 'master', '12', 'Jack'),
                sheet('dx', 'basic', '5', 'Jack'),
                sheet('dx', 'master', '13', 'はっぴー'),
            ],
            { artist: 't+pazolite', releaseDate: '2014-01-01' },
        ),
        song('Link', [sheet('std', 'basic', '2')], { artist: 'ニコ' }),
        song('Destr0yer', [
            sheet('dx', 'basic', '2'),
            sheet('dx', 'master', '12+'),
            sheet('std', 'basic', '4'),
            sheet('std', 'master', '14'),
        ]),
    ]
    const romanizer = { hasJapanese: (t: string) => /[ぁ-ん]/.test(t), romanize: async (t: string) => `romaji(${t})` }
    const { rows } = await buildSongDb({
        folders: ['Oshama Scramble!', 'Oshama Scramble! [DX]', 'Link', 'Destr0yer', 'Destr0yer [ST]'].map(folder),
        songs,
        romanizer: { ...romanizer, hasJapanese: (t: string) => /[ぁ-んァ-ン]/.test(t) },
        aliases: parseAliases(`${ALIAS_TITLES.Link}\tlink-alias\nOshama Scramble!\t\n`),
        overrides: {},
    })
    const row = (title: string) => rows.find((r) => r.title === title)!

    it('gives each folder the levels of its chart type', () => {
        assert.deepEqual(row('Oshama Scramble!').levels, ['4', '12'])
        assert.deepEqual(row('Oshama Scramble! [DX]').levels, ['5', '13'])
    })
    it('takes an untagged folder beside an [ST] one for the DX chart', () => {
        assert.deepEqual(row('Destr0yer').levels, ['2', '12+'])
        assert.deepEqual(row('Destr0yer [ST]').levels, ['4', '14'])
    })
    it("joins the song's designers once each, without zetaraku's placeholder", () =>
        assert.equal(row('Oshama Scramble!').designer, 'Jack,はっぴー'))
    it('romanizes Japanese text only, and leaves out empty fields', () => {
        assert.equal(row('Link').romanizedArtist, 'romaji(ニコ)')
        assert.equal('romanizedTitle' in row('Link'), false)
        assert.equal('designer' in row('Link'), false)
    })
    it("finds aliases under GCM-bot's name for each Link", () => {
        assert.deepEqual(row('Link').communityNames, ['link-alias'])
        assert.equal('communityNames' in row('Oshama Scramble!'), false)
    })
})

describe('listSongFolders', () => {
    it('lists the song folders of every version folder', async () => {
        const tree: Record<string, DriveFile[]> = {
            root: [
                { id: 'v1', name: '01. First Version', modified: '' },
                { id: 'v2', name: '02. Second Version', modified: '' },
            ],
            v1: [{ id: 's1', name: 'Song A', modified: '' }],
            v2: [{ id: 's2', name: 'Song B', modified: '' }],
        }
        const drive: DriveTree = { listSubfolders: async (id) => tree[id] ?? [] }
        assert.deepEqual(await listSongFolders(drive, 'root'), [
            { id: 's1', name: 'Song A', version: '01. First Version' },
            { id: 's2', name: 'Song B', version: '02. Second Version' },
        ])
    })
})

describe('a local folder of songs', () => {
    it("lists each version folder's song folders from the folder itself", async () => {
        const dir = await mkdtemp(join(tmpdir(), 'songs-'))
        for (const path of ['01 First Version/Song A', '02 Second Version/Song B', '02 Second Version/Song C'])
            await mkdir(join(dir, path), { recursive: true })
        const folders = await listSongFolders(new FolderDriveSource(dir), '')
        assert.deepEqual(
            folders.map((f) => [f.id, f.name, f.version]).sort((a, b) => a.join('|').localeCompare(b.join('|'))),
            [
                ['01 First Version/Song A', 'Song A', '01 First Version'],
                ['02 Second Version/Song B', 'Song B', '02 Second Version'],
                ['02 Second Version/Song C', 'Song C', '02 Second Version'],
            ],
        )
    })
    it('names the drive.root setting when Drive has none', async () => {
        const paths = { songsJson: 'x', zetarakuJson: 'x', aliasesTsv: 'x', driveRoot: undefined }
        await assert.rejects(
            refreshSongData(paths, new FolderDriveSource('.'), () => undefined),
            /drive\.root/,
        )
    })
})
