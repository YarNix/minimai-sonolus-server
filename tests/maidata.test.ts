import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { chartDesigner, easyChart, inoteNumbers, matchCharts, readMaidata, songFields } from '../src/catalog/maidata.js'

describe('readMaidata', () => {
    it('reads entries and continues values over following lines', () => {
        const md = readMaidata('&title=Song\r\n&inote_2=(120){4}1,\r\n2,\r\nE\r\n&lv_2=5\n')
        assert.equal(md.title, 'Song')
        assert.equal(md.inote_2, '(120){4}1,\n2,\nE')
        assert.equal(md.lv_2, '5')
    })
    it('lists only charts that have notes', () => {
        const md = readMaidata('&inote_2=1,\n&inote_3=\n&inote_5=2,\n&inote_x=3\n')
        assert.deepEqual(inoteNumbers(md), [2, 5])
    })
})

describe('songFields and chartDesigner', () => {
    const md = readMaidata('&genre= Pop \n&wholebpm=151.5\n&demo_seek=abc\n&des=Song Des\n&des_5=Chart Des\n')
    it('reads genre and bpm, ignores a bad number', () =>
        assert.deepEqual(songFields(md), { genre: 'Pop', wholeBpm: 151.5, demoSeek: undefined, demoLen: undefined }))
    it('reads the preview length, and takes 0 or an empty length for none', () => {
        assert.equal(songFields(readMaidata('&demo_seek=40.5\n&demo_len=14.3\n')).demoLen, 14.3)
        assert.equal(songFields(readMaidata('&demo_len=0\n')).demoLen, undefined)
        assert.equal(songFields(readMaidata('&demo_len=\n')).demoLen, undefined)
    })
    it('prefers the chart designer, then the song designer', () => {
        assert.equal(chartDesigner(md, 5), 'Chart Des')
        assert.equal(chartDesigner(md, 3), 'Song Des')
        assert.equal(chartDesigner({}, 3), undefined)
    })
})

describe('matchCharts', () => {
    it('takes &inote_7 for a song with one level, never another chart, whatever its &lv_N says', () => {
        const md = readMaidata('&lv_1=12?\n&inote_1=1,\n&lv_2=12?\n&inote_2=2,\n&lv_7=12?\n&inote_7=3,\n')
        assert.deepEqual(matchCharts(['12?'], md), [{ index: 0, inote: 7, guessed: false }])
    })
    it('finds no chart for a song with one level whose folder has no &inote_7, or an empty one', () => {
        assert.deepEqual(matchCharts(['12?'], readMaidata('&lv_1=12?\n&inote_1=1,\n&lv_2=12?\n&inote_2=2,\n')), [])
        assert.deepEqual(matchCharts(['12?'], readMaidata('&lv_2=12?\n&inote_2=2,\n&lv_7=12?\n&inote_7=\n')), [])
        assert.deepEqual(matchCharts(['12?'], readMaidata('&inote_3=1,\n')), [])
    })
    it("takes the chart at each difficulty's position for a song with several levels, whatever &lv_N says", () => {
        const md = readMaidata('&inote_2=1,\n&inote_3=2,\n')
        assert.deepEqual(matchCharts(['4', '7'], md), [
            { index: 0, inote: 2, guessed: false },
            { index: 1, inote: 3, guessed: false },
        ])
    })
    it('never gives a difficulty the chart of another that shares its level today (awake, Endless World)', () => {
        // awake: Advanced and Expert are both 9 today; the maidata has 8 and 9.
        const awake = readMaidata('&lv_2=4\n&inote_2=1,\n&lv_3=8\n&inote_3=1,\n&lv_4=9\n&inote_4=1,\n&lv_5=13\n&inote_5=1,\n')
        assert.deepEqual(
            matchCharts(['4', '9', '9', '13'], awake).map((m) => m.inote),
            [2, 3, 4, 5],
        )
        // Endless World: Master and Re:Master are both 13 today; the maidata has 12+ and 13.
        const endless = readMaidata('&lv_5=12+\n&inote_5=1,\n&lv_6=13\n&inote_6=1,\n')
        assert.deepEqual(
            matchCharts([null, null, null, '13', '13'], endless).map((m) => [m.index, m.inote]),
            [
                [3, 5],
                [4, 6],
            ],
        )
    })
    it("gives a difficulty no chart when its position is empty, rather than a neighbour's", () => {
        // Can Do's folder has only Expert, Master and Re:Master.
        const md = readMaidata('&lv_4=9\n&inote_4=1,\n&lv_5=11+\n&inote_5=1,\n&lv_6=13+\n&inote_6=1,\n')
        assert.deepEqual(
            matchCharts(['4', '7+', '10+', '13', '13+'], md).map((m) => [m.index, m.inote]),
            [
                [2, 4],
                [3, 5],
                [4, 6],
            ],
        )
    })
    it('takes &inote_7 without &lv_7, or with another level, as a guess', () => {
        assert.deepEqual(matchCharts(['*'], readMaidata('&inote_7=1,\n')), [{ index: 0, inote: 7, guessed: true }])
        assert.deepEqual(matchCharts(['13?'], readMaidata('&lv_7=12?\n&inote_7=1,\n')), [{ index: 0, inote: 7, guessed: true }])
    })
    it('confirms &inote_7 by its level, ignoring spaces', () =>
        assert.deepEqual(matchCharts(['13+?'], readMaidata('&lv_7= 13 + ?\n&inote_7=1,\n')), [{ index: 0, inote: 7, guessed: false }]))
    it('confirms an utage chart whose &lv_N holds one of its kinds in place of the level', () => {
        const md = readMaidata('&lv_7=藍\n&inote_7=1,\n')
        assert.deepEqual(matchCharts(['13?'], md, ['藍']), [{ index: 0, inote: 7, guessed: false }])
        assert.deepEqual(matchCharts(['13?'], md, ['協']), [{ index: 0, inote: 7, guessed: true }], 'another kind is still a guess')
        const two = readMaidata('&lv_2=協\n&inote_2=1,\n&lv_7=宴\n&inote_7=1,\n')
        assert.deepEqual(matchCharts(['13?'], two, ['協']), [{ index: 0, inote: 7, guessed: true }], 'not the chart of that kind elsewhere')
    })
    it('skips levels that have no chart and empty slots', () => {
        const md = readMaidata('&lv_2=1\n&inote_2=1,\n')
        assert.deepEqual(
            matchCharts(['1', null, '9'], md).map((m) => m.index),
            [0],
        )
    })
})

describe('easyChart', () => {
    const levels = ['2', '5', '8+', '11']
    const md = (text: string) => readMaidata(`${text}&inote_2=1,\n&inote_3=1,\n&inote_4=1,\n&inote_5=1,\n`)

    it('takes &inote_1 as the Easy chart of a song with several levels, at its own &lv_1', () =>
        assert.deepEqual(easyChart(levels, md('&lv_1=1\n&inote_1=(120){4}1,\n')), { inote: 1, level: '1' }))
    it('reads the level as the song rows write levels, without spaces', () =>
        assert.deepEqual(easyChart(levels, md('&lv_1= 2 +\n&inote_1=1,\n')), { inote: 1, level: '2+' }))
    it('keeps an Easy level that is not below Basic, as some old charts have', () =>
        assert.deepEqual(easyChart(['3', '6', '9', '12'], md('&lv_1=3\n&inote_1=1,\n')), { inote: 1, level: '3' }))
    it('gives an Easy chart without &lv_1 no level', () => assert.deepEqual(easyChart(levels, md('&inote_1=1,\n')), { inote: 1 }))
    it('finds none without &inote_1, or with an empty one', () => {
        assert.equal(easyChart(levels, md('&lv_1=1\n')), undefined)
        assert.equal(easyChart(levels, md('&lv_1=1\n&inote_1=\n')), undefined)
        assert.equal(easyChart(levels, md('&lv_1=1\n&inote_1=  \n')), undefined)
    })
    it('finds none for a song with one level, an utage song, whose only chart is &inote_7', () => {
        const utage = readMaidata('&lv_1=1\n&inote_1=(120){4}1,\n&lv_7=12?\n&inote_7=(120){4}2,\n')
        assert.equal(easyChart(['12?'], utage), undefined)
        assert.deepEqual(matchCharts(['12?'], utage), [{ index: 0, inote: 7, guessed: false }])
    })
    it('leaves Basic to Re:Master to matchCharts, which never takes &inote_1 for a song with several levels', () => {
        const charts = md('&lv_1=1\n&inote_1=1,\n&inote_6=1,\n')
        assert.deepEqual(
            matchCharts([...levels, '13'], charts).map((m) => m.inote),
            [2, 3, 4, 5, 6],
        )
    })
})
