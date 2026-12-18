import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Text } from '@sonolus/core'

import type { Playlist } from '../src/catalog/playlists.js'
import type { Chart, Song } from '../src/catalog/schema.js'
import type { ListedReplay } from '../src/db/results.js'
import { GRADE_LABELS, RANKS, achievementText } from '../src/scoring/display.js'
import { NOTE_KINDS } from '../src/scoring/validate.js'
import { CATEGORY_NAMES_INTL } from '../src/sonolus/localization.js'
import { cropText, itemPreview, levelPreview, playlistPreview, postPreview, replayPreview, userPreview } from '../src/sonolus/previews.js'
import { createI18n } from '../src/sonolus/sonolusText.js'

// Sonolus's own keys, with their English texts.
const TEXTS = {
    [Text.Pinned]: 'Pinned',
    [Text.Newest]: 'Newest',
    [Text.Rating]: 'Rating',
    [Text.SeparatorColon]: ': ',
    [Text.PrefixList]: '- ',
}
const i18n = createI18n(TEXTS)

/** A seeded pseudo-random source, so every run sweeps the same cases. */
const random = (seed: number) => () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31
/** Every subset of `keys`. */
const subsets = <K extends string>(keys: readonly K[]): Set<K>[] =>
    Array.from({ length: 2 ** keys.length }, (_, mask) => new Set(keys.filter((_k, i) => mask & (1 << i))))

const chart = (slot: number, more: Partial<Chart> = {}) =>
    ({ name: `level-${slot}`, slot, level: `${slot + 1}`, ...more }) as unknown as Chart
const song = (charts: Chart[], more: Partial<Song> = {}) =>
    ({ songKey: 'song', title: 'Title', artist: 'Artist', charts, ...more }) as unknown as Song
const [KNOWN_CATEGORY, KNOWN_CATEGORY_EN] = Object.entries(CATEGORY_NAMES_INTL)[0]!
const FACTS = { category: KNOWN_CATEGORY, version: 'Version 1', bpm: 150 }
const factLines = (s: Partial<Song>) =>
    [
        s.category && `Category: ${CATEGORY_NAMES_INTL[s.category] ?? s.category}`,
        s.version && `Version: ${s.version}`,
        s.bpm !== undefined && `BPM: ${s.bpm}`,
    ].filter((line): line is string => Boolean(line))
const image = { url: '/files/image', hash: 'hash' }

describe('post previews', () => {
    const post = (tags: string[], body: string | undefined, author = 'Author#tag') =>
        postPreview(i18n, {
            item: {
                name: 'post-1',
                version: 1,
                title: 'Post title',
                author,
                tags: tags.map((title) => ({ title })),
                time: 0,
                thumbnail: image,
            },
            description: body,
        })
    it('shows the title, the thumbnail, the author with the tags, then the body', () => {
        assert.deepEqual(post([Text.Pinned], 'Body.'), {
            title: 'Post title',
            description: 'Author#tag (Pinned)\nBody.',
            image: '/files/image',
        })
    })
    it('joins any number of tags, each converted, and has no parentheses without one', () => {
        const tags = [Text.Pinned, Text.Newest, 'plain', '#NOT_A_SONOLUS_KEY']
        for (let n = 0; n <= tags.length; n++) {
            const shown = tags.slice(0, n).map((t) => i18n.i18nText(t))
            assert.equal(post(tags.slice(0, n), 'Body.').description!.split('\n')[0], n ? `Author#tag (${shown.join(', ')})` : 'Author#tag')
        }
    })
    it('converts the author like any text', () => {
        assert.equal(post([], 'Body.', Text.Pinned).description, 'Pinned\nBody.')
    })
    it('converts the body line by line, trims it, then crops it, for bodies of any length', () => {
        const next = random(1)
        for (let length = 0; length <= 600; length += 7) {
            const words = Array.from({ length }, () =>
                next() < 0.1 ? `\n${Text.PrefixList}:item` : 'w'.repeat(1 + Math.floor(next() * 9)),
            )
            const body = words.join(' ').slice(0, length)
            const description = post([], body).description!
            const shown = cropText(i18n.i18nMultilineText(body).trim())
            assert.equal(description, shown ? `Author#tag\n${shown}` : 'Author#tag', JSON.stringify(body))
        }
    })
    it('shows the author alone without a body', () => {
        assert.equal(post([], undefined).description, 'Author#tag')
    })
})

describe('level previews', () => {
    it('shows `[level] title`, the cover, and the facts in order', () => {
        const c = chart(3, { level: '12+', internalLevel: '12.8', designer: 'Designer' })
        assert.deepEqual(levelPreview({ song: song([c], FACTS), chart: c }, image), {
            title: '[12+] Title',
            description: `Artist\nDesigner\nLevel: 12.8\nCategory: ${KNOWN_CATEGORY_EN}\nVersion: Version 1\nBPM: 150`,
            image: '/files/image',
        })
    })
    it('leaves out each missing line, whichever are missing', () => {
        const optional = ['designer', 'internalLevel', 'category', 'version', 'bpm'] as const
        for (const present of subsets(optional)) {
            const c = chart(0, {
                designer: present.has('designer') ? 'D' : undefined,
                internalLevel: present.has('internalLevel') ? '1.0' : undefined,
            })
            const facts = {
                category: present.has('category') ? 'Unnamed category' : undefined,
                version: present.has('version') ? 'V' : undefined,
                bpm: present.has('bpm') ? 0 : undefined,
            }
            const expected = ['Artist', ...(c.designer ? ['D'] : []), ...(c.internalLevel ? ['Level: 1.0'] : []), ...factLines(facts)]
            assert.equal(levelPreview({ song: song([c], facts), chart: c }, image).description, expected.join('\n'), [...present].join(','))
        }
    })
    it('names every known category in English, and keeps an unknown one as stored', () => {
        for (const [category, english] of [...Object.entries(CATEGORY_NAMES_INTL), ['Unnamed category', 'Unnamed category']]) {
            const c = chart(0)
            assert.equal(levelPreview({ song: song([c], { category }), chart: c }, image).description, `Artist\nCategory: ${english}`)
        }
    })
    it('falls back to no image when the cover has no URL', () => {
        const c = chart(0)
        assert.equal(levelPreview({ song: song([c]), chart: c }, { url: null }).image, undefined)
        assert.equal(levelPreview({ song: song([c]), chart: c }, undefined).image, undefined)
    })
})

describe('playlist previews', () => {
    it('shows the title, the thumbnail, the artist, the levels and the first song’s facts', () => {
        const charts = [chart(1, { internalLevel: '2.5' }), chart(0)]
        assert.deepEqual(playlistPreview({ name: 'song', title: 'Title', songs: [song(charts, FACTS)] }, image), {
            title: 'Title',
            description: `Artist\nLevel: 1 / 2 (2.5)\nCategory: ${KNOWN_CATEGORY_EN}\nVersion: Version 1\nBPM: 150`,
            image: '/files/image',
        })
    })
    it('lists the charts easiest first whatever their order, an unmeasured one by its level alone', () => {
        const next = random(2)
        for (let round = 0; round < 50; round++) {
            const charts = Array.from({ length: 1 + Math.floor(next() * 7) }, (_, slot) =>
                chart(slot, next() < 0.5 ? { internalLevel: `${slot + 1}.${Math.floor(next() * 10)}` } : {}),
            )
            const shuffled = [...charts].sort(() => next() - 0.5)
            const expected = charts.map((c) => (c.internalLevel ? `${c.level} (${c.internalLevel})` : c.level)).join(' / ')
            const playlist: Playlist = { name: 'song', title: 'Title', songs: [song(shuffled)] }
            assert.equal(playlistPreview(playlist, image).description, `Artist\nLevel: ${expected}`)
        }
    })
    it('gives each song of a group its own Level line, and takes the facts from the first', () => {
        for (let n = 1; n <= 4; n++) {
            const songs = Array.from({ length: n }, (_, i) => song([chart(i)], i === 0 ? FACTS : { version: 'Other' }))
            const lines = playlistPreview({ name: 'song', title: 'Title', songs }, image).description!.split('\n')
            assert.deepEqual(
                lines.slice(1, 1 + n),
                songs.map((_s, i) => `Level: ${i + 1}`),
            )
            assert.deepEqual(lines.slice(1 + n), factLines(FACTS))
        }
    })
})

describe('replay previews', () => {
    const NOTES = 1000
    const MAX_DX = NOTES * 3
    const c = chart(3, { level: '12+', notes: { tap: NOTES, hold: 0, slide: 0, touch: 0, break: 0 } })
    const entry = { song: song([c]), chart: c }
    const replay = (more: Partial<ListedReplay> = {}) =>
        ({
            playerName: 'Player',
            playerHandle: 'tag',
            accepted: true,
            achievementUnits: 1_000_000,
            dxScore: 2000,
            maxCombo: 500,
            grade: 'FC',
            judgments: { tap: { CRITICAL_PERFECT: 500 } },
            ...more,
        }) as ListedReplay
    const lines = (r: ListedReplay, e = entry) => replayPreview(r, e, image).description!.split('\n')

    it('shows `[level] title`, the level’s cover, the player, the combo, the score and the judgments', () => {
        assert.deepEqual(replayPreview(replay(), entry, image), {
            title: '[12+] Title',
            description: "Player#tag's replay\nCombo: 500\nFC 100.0000% SSS 2000 |\n500 / 0 / 0 / 0 / 0",
            image: '/files/image',
        })
    })
    it('writes every rank and clear grade: the grade only when there is one', () => {
        for (const [units, rank] of RANKS)
            for (const grade of [...Object.keys(GRADE_LABELS), 'CLEAR', undefined]) {
                const label = grade && GRADE_LABELS[grade]
                const expected = `${label ? `${label} ` : ''}${achievementText(units)} ${rank} 2000 |`
                assert.equal(lines(replay({ achievementUnits: units, grade }))[2], expected, `${units} ${grade}`)
            }
    })
    it('adds the DX stars by share of the maximum, none below the lowest, none without a note count', () => {
        const thresholds: [number, string][] = [
            [0.97, '✧✧✧✧✧'],
            [0.95, '✧✧✧✧'],
            [0.93, '✧✧✧'],
            [0.9, '✧✧'],
            [0.85, '✧'],
        ]
        for (const [share, stars] of thresholds) {
            const at = Math.ceil(share * MAX_DX)
            assert.ok(lines(replay({ dxScore: at }))[2]!.endsWith(` ${at} ${stars} |`), `${share}`)
            assert.ok(!lines(replay({ dxScore: at - 1 }))[2]!.endsWith(` ${stars} |`), `below ${share}`)
        }
        assert.ok(lines(replay({ dxScore: 0 }))[2]!.endsWith(' 0 |'))
        const unknown = chart(3, { level: '12+' })
        assert.ok(lines(replay({ dxScore: MAX_DX }), { song: song([unknown]), chart: unknown })[2]!.endsWith(` ${MAX_DX} |`))
    })
    it('adds the judgments over every kind of note into the five columns', () => {
        // Critical perfect | perfect (high, low) | great (critical, high, low) | good | miss (and unscored).
        const columns = [
            ['CRITICAL_PERFECT'],
            ['HIGH_PERFECT', 'LOW_PERFECT'],
            ['CRITICAL_GREAT', 'HIGH_GREAT', 'LOW_GREAT'],
            ['GOOD'],
            ['MISS', 'unscored'],
        ]
        const next = random(3)
        for (let round = 0; round < 50; round++) {
            const judgments = Object.fromEntries(
                NOTE_KINDS.filter(() => next() < 0.7).map((kind) => [
                    kind,
                    Object.fromEntries(
                        columns
                            .flat()
                            .filter(() => next() < 0.6)
                            .map((name) => [name, Math.floor(next() * 300)]),
                    ),
                ]),
            )
            const totals = columns.map((names) =>
                Object.values(judgments).reduce((n, counts) => n + names.reduce((m, name) => m + (counts[name] ?? 0), 0), 0),
            )
            assert.equal(lines(replay({ judgments }))[3], totals.join(' / '))
        }
    })
    it('leaves out a missing combo or missing judgments', () => {
        assert.deepEqual(lines(replay({ maxCombo: undefined, judgments: undefined })), ["Player#tag's replay", 'FC 100.0000% SSS 2000 |'])
    })
    it('says Disqualified for a play that is not ranked or has no score', () => {
        for (const more of [{ accepted: false }, { achievementUnits: undefined }, { dxScore: undefined }])
            assert.deepEqual(lines(replay(more)), ["Player#tag's replay", 'Disqualified'], JSON.stringify(more))
    })
})

describe('user previews', () => {
    it('shows the item’s title, no image, and the description converted line by line', () => {
        assert.deepEqual(
            userPreview(i18n, {
                item: { title: 'Player#tag' },
                description: `${Text.Rating}:${Text.SeparatorColon}:100\nplain\n${Text.Pinned}`,
            }),
            {
                title: 'Player#tag',
                description: 'Rating: 100\nplain\nPinned',
                image: null,
            },
        )
    })
    it('has no description without one, so the generic one stays', () => {
        assert.equal(userPreview(i18n, { item: { title: 'Player#tag' } }).description, undefined)
    })
})

describe('other item previews', () => {
    const titles: [Parameters<typeof itemPreview>[1]['item']['title'], string][] = [
        ['Plain', 'Plain'],
        [Text.Pinned, 'Pinned'],
        ['##LOCALIZE:{"xx":"Other","en":"English"}', 'English'],
        [{ xx: 'Other', en: 'English' }, 'English'],
        [{ xx: 'Only' }, 'Only'],
    ]
    it('shows the title in English, converted, whatever form it comes in', () => {
        for (const [title, shown] of titles)
            assert.equal(itemPreview(i18n, { item: { title, thumbnail: image } }).title, shown, JSON.stringify(title))
    })
    it('shows the thumbnail and the description, converted', () => {
        assert.deepEqual(itemPreview(i18n, { item: { title: 'Item', thumbnail: image }, description: `${Text.Newest}\nmore` }), {
            title: 'Item',
            description: 'Newest\nmore',
            image: '/files/image',
        })
        assert.equal(itemPreview(i18n, { item: { title: 'Item', thumbnail: image } }).description, undefined)
    })
})

describe('cropText', () => {
    it('keeps short text, and cuts long text on a word boundary with ..., for text of any length and shape', () => {
        const next = random(4)
        for (let round = 0; round < 300; round++) {
            const text = Array.from({ length: Math.floor(next() * 80) }, () =>
                'x'.repeat(1 + Math.floor(next() * (next() < 0.05 ? 300 : 12))),
            ).join(next() < 0.2 ? '\n' : ' ')
            for (const limit of [200, 50]) {
                const cropped = cropText(text, limit)
                if (text.length <= limit) {
                    assert.equal(cropped, text)
                    continue
                }
                assert.ok(cropped.endsWith('...'))
                const kept = cropped.slice(0, -3)
                assert.ok(kept.length <= limit, `${kept.length} > ${limit}`)
                assert.ok(text.startsWith(kept))
                // Either at a word's end, or one word longer than the limit cut where it reached it.
                const atBoundary = /\s/.test(text[kept.length] ?? ' ')
                assert.ok(atBoundary || kept.length === limit, JSON.stringify(cropped))
            }
        }
    })
})
