import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { randomPage, readCursor } from '../src/catalog/randomCursor.js'

describe('random list cursors', () => {
    const items = Array.from({ length: 45 }, (_, i) => i)
    it('pages through one order, each page naming the next by its seed and offset, the last naming none', () => {
        const first = randomPage(items, { seed: 7, offset: 0 })
        assert.deepEqual(first, { pageCount: -1, items: items.slice(0, 20), cursor: '7.20' })
        const second = randomPage(items, readCursor(first.cursor)!)
        assert.deepEqual(second, { pageCount: -1, items: items.slice(20, 40), cursor: '7.40' })
        assert.deepEqual(randomPage(items, readCursor(second.cursor)!), { pageCount: -1, items: items.slice(40), cursor: undefined })
    })
    it('names no next page when the list ends exactly at a page', () => {
        assert.equal(randomPage(items.slice(0, 20), { seed: 7, offset: 0 }).cursor, undefined)
    })
    it('reads a cursor of ours and nothing else', () => {
        assert.deepEqual(readCursor('4294967295.40'), { seed: 4294967295, offset: 40 })
        for (const cursor of [undefined, '', '7', '7.', '.20', '-1.20', '7.-20', '7.2.0', 'a.20', '4294967296.20', '7.20000000', ' 7.20'])
            assert.equal(readCursor(cursor), undefined, String(cursor))
    })
})
