import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { indexZetaraku, matchSheets, type ZetarakuData } from '../src/catalog/zetaraku.js'
import type { SongRow } from '../src/ingest/rows.js'
import { readJson } from './support.js'

const rows = await readJson<SongRow[]>('dev-songs.rows.json')
const data = await readJson<ZetarakuData>('zetaraku.dev.json')
const zetaraku = indexZetaraku(data)
const match = (title: string) => {
    const row = rows.find((r) => r.title === title)!
    return matchSheets(row.levels, row.title, zetaraku.song(row.zetarakuId)!)
}

describe('matchSheets on real rows', () => {
    it('finds every development row', () => assert.ok(rows.every((r) => zetaraku.song(r.zetarakuId))))

    it('tells the standard and DX versions of one songId apart', () => {
        assert.equal(match('君の知らない物語').type, 'std')
        assert.equal(match('君の知らない物語 [DX]').type, 'dx')
        assert.deepEqual(
            match('君の知らない物語 [DX]').sheets.map((s) => s?.level),
            ['3', '6', '8', '12'],
        )
    })

    it('keeps the type when the levels were re-rated since the chart was converted', () => {
        const signs = match('Signs Of Love (“Never More” ver.)')
        const row = rows.find((r) => r.title.startsWith('Signs Of Love'))!
        assert.equal(signs.sheets.length, row.levels.length)
        assert.ok(signs.sheets.every(Boolean))
    })

    it('gives utage rows their utage sheet', () => {
        const coop = rows.find((r) => r.zetarakuId === '[協]Love You')!
        const m = matchSheets(coop.levels, coop.title, zetaraku.song(coop.zetarakuId)!)
        assert.equal(m.type, 'utage')
        assert.equal(m.sheets[coop.levels.findIndex(Boolean)]?.difficulty, '【協】')
    })

    it('carries internal levels', () => {
        const values = rows.flatMap((r) =>
            matchSheets(r.levels, r.title, zetaraku.song(r.zetarakuId)!).sheets.map((s) => s?.internalLevelValue),
        )
        assert.ok(values.some((v) => v !== undefined && !Number.isInteger(v)))
    })

    it('shortens version names', () => {
        assert.equal(zetaraku.versionLabel('FESTiVAL PLUS'), 'FESTiVAL+')
        // A version named for the game, then its own word: the label keeps the word alone.
        const deluxe = data.versions.find((v) => v.version.endsWith('でらっくす'))!
        assert.equal(zetaraku.versionLabel(deluxe.version), 'でらっくす')
        assert.equal(zetaraku.versionLabel('Unknown'), 'Unknown')
    })
})
