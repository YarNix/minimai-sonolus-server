import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { ZetarakuSheet, ZetarakuSong } from '../src/catalog/zetaraku.js'
import type { DriveFile, DriveTree } from '../src/drive/source.js'
import { ALIAS_TITLES, buildSongDb, listSongFolders, parseAliases } from '../src/songdb/build.js'
import { matchFolders, type SongFolder } from '../src/songdb/match.js'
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
const pairsOf = (folders: SongFolder[], songs: ZetarakuSong[], overrides: Record<string, string> = {}) => {
    const { pairs, report } = matchFolders(folders, songs, overrides)
    return { map: Object.fromEntries(pairs.map((p) => [p.folder.name, p.song.songId])), how: Object.fromEntries(pairs.map((p) => [p.folder.name, p.how])), report }
}

describe('names', () => {
    it('compares names without case, width or punctuation, folding Greek lookalikes', () => {
        assert.equal(nameKey('Re_Unknown X'), nameKey('Re:Unknown X'))
        assert.equal(nameKey('ボックスワンターバ～ン'), nameKey('ボックスワンターバ〜ン'))
        assert.equal(nameKey('KHYMEXA'), nameKey('KHYMΞXΛ'))
        assert.notEqual(nameKey('∀'), '')
    })
    it('reads type, kind, number and variant tags off folder names', () => {
        assert.deepEqual(parseFolderName('Oshama Scramble! [DX]'), { name: 'Oshama Scramble! [DX]', plain: 'Oshama Scramble!', key: 'oshamascramble', type: 'dx' })
        assert.deepEqual(parseFolderName('[宴 NO.3] Garakuta Doll Play').utage, { key: 'garakutadollplay', kind: '宴', ordinal: 3, variants: [] })
        assert.deepEqual(parseFolderName('[協] 青春コンプレックス [1P] [EASY]').utage?.variants, ['1P', 'EASY'])
        assert.equal(parseFolderName('【東方ニコカラ】秘神マターラ').utage, undefined)
    })
    it("reads zetaraku's utage entries, keeping a song's own parenthesis", () => {
        assert.deepEqual(parseUtageEntry('(宴) Garakuta Doll Play (3)', '【宴】'), { key: 'garakutadollplay', kind: '宴', ordinal: 3, variant: undefined })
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
        // Removed entries and their current twins: by comment, and by kind.
        utage('(宴) Garakuta Doll Play (1)', '宴', '*', 'Jackの現代風アレンジ版'),
        utage('(宴) Garakuta Doll Play (2)', '宴', '*', 'はっぴーの若干ストイック気味版'),
        utage('[J]Garakuta Doll Play', 'J', '14?', 'Jackの現代風アレンジ版'),
        utage('[は]Garakuta Doll Play', 'は', '14?', 'はっぴーの若干ストイック気味版'),
        utage('(宴) Love You', '協', '*'),
        utage('[協]Love You', '協', '12?'),
        // Kinds tell charts of one title apart.
        utage('[好]好きな惣菜発表ドラゴン', '好'),
        utage('[龍]好きな惣菜発表ドラゴン', '龍'),
        // Versions, and difficulty-named entries.
        utage('[協]青春コンプレックス（入門編）', '協'),
        utage('[協]青春コンプレックス（ヒーロー級）', '協'),
        utage('(宴) Wonderland Wars オープニング (EASY)', '宴', '*'),
        utage('(宴) Wonderland Wars オープニング (BASIC)', '宴', '*'),
        // The only chart of its title, whatever the folder's kind says.
        utage('[宴]CYCLES', '宴'),
        // Two charts nothing tells apart.
        utage('(宴) 全世界共通 (1)', '宴', '*'),
        utage('(宴) 全世界共通 (2)', '宴', '*'),
    ]
    const names = [
        '[宴 NO.1] Garakuta Doll Play',
        '[宴 NO.2] Garakuta Doll Play',
        '[協] Love You',
        '[好] 好きな惣菜発表ドラゴン',
        '[龍] 好きな惣菜発表ドラゴン',
        '[協] 青春コンプレックス [1P] [EASY]',
        '[協] 青春コンプレックス [2P] [EASY]',
        '[協] 青春コンプレックス [1P] [HARD]',
        '[宴 NO.2] Wonderland Wars オープニング',
        '[耐] CYCLES',
        '[宴] 全世界共通',
        '[X]',
    ]
    const { map, how, report } = pairsOf(names.map(folder), [...songs, song('[X]', [sheet('std', 'basic', '5')])])

    it('pairs numbered folders through the removed entries to the current ones', () => {
        assert.equal(map['[宴 NO.1] Garakuta Doll Play'], '[J]Garakuta Doll Play')
        assert.equal(map['[宴 NO.2] Garakuta Doll Play'], '[は]Garakuta Doll Play')
        assert.equal(how['[宴 NO.1] Garakuta Doll Play'], 'ordinal')
    })
    it('points a chart listed twice at its current entry', () => assert.equal(map['[協] Love You'], '[協]Love You'))
    it('tells charts of one title apart by kind', () => {
        assert.equal(map['[好] 好きな惣菜発表ドラゴン'], '[好]好きな惣菜発表ドラゴン')
        assert.equal(map['[龍] 好きな惣菜発表ドラゴン'], '[龍]好きな惣菜発表ドラゴン')
    })
    it('pairs version folders, both players with one chart', () => {
        assert.equal(map['[協] 青春コンプレックス [1P] [EASY]'], '[協]青春コンプレックス（入門編）')
        assert.equal(map['[協] 青春コンプレックス [2P] [EASY]'], '[協]青春コンプレックス（入門編）')
        assert.equal(map['[協] 青春コンプレックス [1P] [HARD]'], '[協]青春コンプレックス（ヒーロー級）')
    })
    it('numbers difficulty-named entries in game order', () =>
        assert.equal(map['[宴 NO.2] Wonderland Wars オープニング'], '(宴) Wonderland Wars オープニング (BASIC)'))
    it('takes the only chart of a title', () => assert.equal(how['[耐] CYCLES'], 'only one'))
    it('treats a bracketed song title as a song', () => assert.equal(map['[X]'], '[X]'))
    it('reports a tie instead of guessing', () => {
        assert.equal(map['[宴] 全世界共通'], undefined)
        assert.match(report.unmatchedFolders.find((f) => f.name === '[宴] 全世界共通')!.reason, /cannot tell apart/)
        assert.ok(report.unpairedUtage.includes('(宴) 全世界共通 (1)'))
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
            [sheet('std', 'basic', '4', '-'), sheet('std', 'master', '12', 'Jack'), sheet('dx', 'basic', '5', 'Jack'), sheet('dx', 'master', '13', 'はっぴー')],
            { artist: 't+pazolite', releaseDate: '2014-01-01' },
        ),
        song('Link', [sheet('std', 'basic', '2')], { artist: 'ニコ' }),
        song('Destr0yer', [sheet('dx', 'basic', '2'), sheet('dx', 'master', '12+'), sheet('std', 'basic', '4'), sheet('std', 'master', '14')]),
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
    it("joins the song's designers once each, without zetaraku's placeholder", () => assert.equal(row('Oshama Scramble!').designer, 'Jack,はっぴー'))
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
            root: [{ id: 'v1', name: '01. First Version', modified: '' }, { id: 'v2', name: '02. Second Version', modified: '' }],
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
