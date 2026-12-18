import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Text, TextFunction } from '@sonolus/core'

import { createI18n } from '../src/sonolus/sonolusText.js'

// Sonolus's own keys, with their English texts (the web UI's generate-i18n table), one of each shape: plain words, a
// prefix, a separator, and `{0}` formats.
const WORDS = { [Text.Pinned]: 'Pinned', [Text.Newest]: 'Newest', [Text.Rating]: 'Rating' }
const FORMATS = {
    [Text.PrefixList]: '- ',
    [Text.SeparatorColon]: ': ',
    [Text.SurroundParentheses]: '({0})',
    [Text.SurroundQuotesDouble]: '"{0}"',
}
const UNITS = {
    [Text.SecondPast]: '{0}s ago',
    [Text.SecondFuture]: 'In {0}s',
    [Text.MinutePast]: '{0}m ago',
    [Text.MinuteFuture]: 'In {0}m',
    [Text.HourPast]: '{0}h ago',
    [Text.HourFuture]: 'In {0}h',
    [Text.DayPast]: '{0}d ago',
    [Text.DayFuture]: 'In {0}d',
    [Text.MonthPast]: '{0}mo ago',
    [Text.MonthFuture]: 'In {0}mo',
    [Text.YearPast]: '{0}y ago',
    [Text.YearFuture]: 'In {0}y',
}
const TEXTS: Record<string, string> = { ...WORDS, ...FORMATS, ...UNITS }
/** A key no table has. */
const UNKNOWN = '#NOT_A_SONOLUS_KEY'
const NOW = Date.UTC(2030, 5, 15, 12)
const { i18nText, i18nMultilineText } = createI18n(TEXTS, () => NOW)
/** A key's format applied as the web UI does: `{0}` replaced, else the text in front. */
const apply = (format: string, value: string) => (format.includes('{0}') ? format.replace('{0}', value) : `${format}${value}`)

describe('Sonolus text, as the web UI shows it in English', () => {
    it('gives every whole-line key its text', () => {
        for (const [key, text] of Object.entries(TEXTS)) assert.equal(i18nText(key), text, key)
    })
    it('applies every key’s format to the converted rest', () => {
        const rests: [string, string][] = [...Object.entries(WORDS), ['plain', 'plain'], [UNKNOWN, UNKNOWN]]
        for (const [head, format] of Object.entries(TEXTS))
            for (const [rest, shown] of rests) assert.equal(i18nText(`${head}:${rest}`), apply(format, shown), `${head}:${rest}`)
    })
    it('nests formats to any depth', () => {
        const heads = Object.keys(FORMATS)
        for (let depth = 1; depth <= 4; depth++) {
            const chain = Array.from({ length: depth }, (_, i) => heads[i % heads.length]!)
            const expected = chain.reduceRight((value, head) => apply(TEXTS[head]!, value), 'Pinned')
            assert.equal(i18nText(`${chain.join(':')}:${Text.Pinned}`), expected, chain.join(':'))
        }
    })
    it('localizes to English, else the first text, and gives bad input back as it is', () => {
        const cases: [string, string][] = [
            ['{"en":"English","xx":"Other"}', 'English'],
            ['{"xx":"Other","en":"English"}', 'English'],
            ['{"xx":"First","yy":"Second"}', 'First'],
            ['{}', ''],
            ['{oops', '{oops'],
            ['{"en":1}', '{"en":1}'],
            ['null', 'null'],
            ['"string"', '"string"'],
        ]
        for (const [arg, shown] of cases) assert.equal(i18nText(`${TextFunction.Localize}:${arg}`), shown, arg)
    })
    it('escapes anything, keys and colons included', () => {
        for (const rest of [Text.Pinned, `${Text.PrefixList}:${Text.Pinned}`, 'a:b:c', ''])
            assert.equal(i18nText(`${TextFunction.Escape}:${rest}`), rest)
    })
    it('writes full times in US English, UTC, and gives a non-time back as it is', () => {
        assert.equal(i18nText(`${TextFunction.TimeFull}:${Date.UTC(2030, 0, 2, 3, 4, 5)}`), '1/2/2030, 3:04:05 AM')
        assert.equal(i18nText(`${TextFunction.TimeFull}:${Date.UTC(2030, 11, 31, 23, 59, 59)}`), '12/31/2030, 11:59:59 PM')
        for (const value of ['0', 'abc', '']) assert.equal(i18nText(`${TextFunction.TimeFull}:${value}`), value)
    })
    it('writes relative times in the largest whole unit, past and future', () => {
        const S = 1000
        const units: [number, keyof typeof UNITS, keyof typeof UNITS][] = [
            [S, Text.SecondPast, Text.SecondFuture],
            [60 * S, Text.MinutePast, Text.MinuteFuture],
            [3600 * S, Text.HourPast, Text.HourFuture],
            [86_400 * S, Text.DayPast, Text.DayFuture],
            [30 * 86_400 * S, Text.MonthPast, Text.MonthFuture],
            [365 * 86_400 * S, Text.YearPast, Text.YearFuture],
        ]
        for (const [size, past, future] of units)
            for (const n of [1, 2, 7]) {
                // A little over n units, so that rounding never moves it to the unit below.
                const offset = n * size + 10
                if (units.some(([bigger]) => bigger > size && offset >= bigger)) continue
                assert.equal(i18nText(`${TextFunction.TimeRelative}:${NOW - offset}`), UNITS[past].replace('{0}', `${n}`), `${n} ${past}`)
                assert.equal(
                    i18nText(`${TextFunction.TimeRelative}:${NOW + offset}`),
                    UNITS[future].replace('{0}', `${n}`),
                    `${n} ${future}`,
                )
            }
        for (const value of ['0', 'abc']) assert.equal(i18nText(`${TextFunction.TimeRelative}:${value}`), value)
    })
    it('leaves unknown keys, sentences and keys inside a line as they are', () => {
        const texts = [
            UNKNOWN,
            `${UNKNOWN}:${Text.Pinned}`,
            `A sentence with ${Text.Pinned} inside.`,
            `https://example.com/a${Text.Pinned}`,
            'Label: value',
            '',
        ]
        for (const text of texts) assert.equal(i18nText(text), text)
    })
    it('converts each line on its own', () => {
        const lines = [Text.Pinned, 'plain', `${Text.PrefixList}:${Text.Newest}`, '', `${TextFunction.Escape}:${Text.Pinned}`]
        assert.equal(i18nMultilineText(lines.join('\n')), lines.map((line) => i18nText(line)).join('\n'))
        assert.equal(i18nMultilineText(lines.join('\n')), `Pinned\nplain\n- Newest\n\n${Text.Pinned}`)
    })
    it('with no texts at all, leaves every key as it is', () => {
        const bare = createI18n({})
        for (const key of Object.keys(TEXTS)) assert.equal(bare.i18nText(key), key)
    })
})
