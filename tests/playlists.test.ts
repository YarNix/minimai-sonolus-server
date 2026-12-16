import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { groupPlaylists } from '../src/catalog/playlists.js'
import type { Song } from '../src/catalog/schema.js'
import { toPlaylistModel } from '../src/sonolus/levelItem.js'

let n = 0
const song = (title: string, type: Song['type'], designer?: string): Song =>
    ({
        songKey: `song-${++n}`,
        title,
        type,
        artist: 'Artist',
        designer,
        charts: [{ slot: 6, inote: 7, name: `level-${n}`, level: '13?' }],
        files: { maidata: { id: 'm', modified: 't', ext: 'txt' }, track: { id: 't', modified: 't', ext: 'mp3' } },
    }) as Song

describe('playlists', () => {
    const plain = song('Garakuta Doll Play', 'std')
    const numbered = [song('[宴 NO.2] Garakuta Doll Play', 'utage'), song('[宴 NO.1] Garakuta Doll Play', 'utage')]
    const buddy = [song('[奏] 洗脳 [2P]', 'utage', 'B'), song('[奏] 洗脳 [1P]', 'utage', 'A')]
    const events = [song('[譜] 好きな惣菜発表ドラゴン', 'utage'), song('[龍] 好きな惣菜発表ドラゴン', 'utage')]
    const alone = song('[協] Love You', 'utage')
    const { playlists, bySong, byName } = groupPlaylists([plain, ...numbered, ...buddy, ...events, alone])
    const of = (s: Song) => bySong.get(s)!

    it('keeps a song alone as its own playlist, by its key and title', () => {
        assert.deepEqual([of(plain).name, of(plain).title, of(plain).songs], [plain.songKey, plain.title, [plain]])
        assert.deepEqual([of(alone).name, of(alone).title], [alone.songKey, '[協] Love You'])
    })
    it("groups utage songs of one title: numbered charts, a buddy chart's players, other events' kinds", () => {
        assert.equal(playlists.length, 5)
        assert.deepEqual(of(numbered[0]!).songs, [numbered[1], numbered[0]], 'NO.1 first')
        assert.equal(of(numbered[0]!).title, '[宴] Garakuta Doll Play')
        assert.deepEqual(of(buddy[0]!).songs, [buddy[1], buddy[0]], '[1P] first')
        assert.equal(of(buddy[0]!).title, '[奏] 洗脳')
        assert.equal(of(events[0]!).title, '[宴] 好きな惣菜発表ドラゴン', 'different kinds')
        assert.notEqual(of(plain), of(numbered[0]!), 'never with the non-utage song')
    })
    it("is named by its first member's key, and found by any member's", () => {
        const group = of(buddy[0]!)
        assert.equal(group.name, buddy[1]!.songKey)
        assert.equal(byName.get(buddy[0]!.songKey), group)
        assert.equal(byName.get(buddy[1]!.songKey), group)
    })
    it("lists every member's levels, member by member, with every designer", () => {
        const model = toPlaylistModel(of(buddy[0]!), { engine: 'minimai', sha1: () => undefined })
        assert.deepEqual(
            model.levels.map((l) => (typeof l === 'string' ? l : l.name)),
            [buddy[1]!.charts[0]!.name, buddy[0]!.charts[0]!.name],
        )
        assert.equal(model.author, 'A, B')
    })
})
