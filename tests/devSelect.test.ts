import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import { parseDevSongs, selectSongs } from '../src/ingest/devSelect.js'
import type { SongRow } from '../src/ingest/rows.js'
import { FIXTURES, readJson } from './support.js'

describe('parseDevSongs', () => {
    it('skips comments and blank lines', () => {
        assert.deepEqual(parseDevSongs('# c\n\nA\tB\n# d\nC\tD\n'), [
            { zetarakuId: 'A', title: 'B' },
            { zetarakuId: 'C', title: 'D' },
        ])
    })
    it('rejects a line without a tab', () => assert.throws(() => parseDevSongs('only one column'), /expected/))
})

describe('dev-songs.txt', async () => {
    const wanted = parseDevSongs(await readFile(join(FIXTURES, 'dev-songs.txt'), 'utf8'))
    const rows = await readJson<SongRow[]>('dev-songs.rows.json')

    it('lists 19 distinct songs', () => {
        assert.equal(wanted.length, 19)
        assert.equal(new Set(wanted.map((w) => `${w.zetarakuId}\t${w.title}`)).size, 19)
    })
    it('selects them in file order, including both versions of a shared zetarakuId', () => {
        const selected = selectSongs(rows, wanted)
        assert.deepEqual(
            selected.map((r) => r.title),
            wanted.map((w) => w.title),
        )
        assert.equal(selected.filter((r) => r.zetarakuId === '君の知らない物語').length, 2)
    })
    it('says which entries are missing', () => assert.throws(() => selectSongs(rows, [{ zetarakuId: 'x', title: 'y' }]), /x \/ y/))
})
