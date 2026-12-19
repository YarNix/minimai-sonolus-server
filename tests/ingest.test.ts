import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import type { Catalog } from '../src/catalog/schema.js'
import type { KnownSong } from '../src/db/levels.js'
import { SourceCache } from '../src/files/sources.js'
import { ingestSongs } from '../src/ingest/ingest.js'
import type { SongRow } from '../src/ingest/rows.js'
import { DriveError, type DriveSource } from '../src/drive/source.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { indexZetaraku, type ZetarakuData } from '../src/catalog/zetaraku.js'
import { fixtureDrive, ingestSample, readJson, sampleRows, sampleZetaraku } from './support.js'

/** The songs of a catalog, as the database knows them once it is recorded. */
const knownOf = (catalog: Catalog): KnownSong[] =>
    catalog.songs.map(({ songKey, folderId, zetarakuId, title, addedAt }) => ({ songKey, folderId, zetarakuId, title, addedAt }))

const find = (catalog: Awaited<ReturnType<typeof ingestSample>>['catalog'], title: string, zid?: string) =>
    catalog.songs.find((s) => s.title === title && (zid === undefined || s.zetarakuId === zid))!

describe('ingest of the sample folders', async () => {
    const { catalog, report } = await ingestSample()

    it('skips a folder with no cover and says why', () => {
        assert.equal(catalog.songs.length, 5)
        assert.match(report.find((r) => r.title === 'No Cover')!.warnings[0]!, /missing cover/)
    })

    it('takes type, version, category and BPM from zetaraku, the rest from the maidata', () => {
        const plain = find(catalog, 'Plain Song')
        assert.equal(plain.type, 'std')
        assert.equal(plain.version, 'One')
        assert.equal(plain.category, 'Test Category')
        assert.equal(plain.bpm, 121)
        assert.equal(plain.demoSeek, 12.5)
        assert.equal(plain.demoLen, 14.3)
        const ogg = find(catalog, 'おぐ')
        assert.equal(ogg.type, 'dx')
        assert.equal(ogg.version, 'Two+')
        assert.equal(ogg.bpm, undefined)
        assert.equal(plain.files.track.ext, 'mp3')
        assert.equal(find(catalog, 'おぐ').files.track.ext, 'ogg')
    })

    it('matches each chart to its &inote_N and designer', () => {
        const plain = find(catalog, 'Plain Song')
        assert.deepEqual(
            plain.charts.map((c) => c.inote),
            [1, 2, 3, 4, 5],
        )
        assert.deepEqual(
            plain.charts.map((c) => c.designer),
            ['Easy Maker', 'Song Designer', 'Song Designer', 'Song Designer', 'Master Maker'],
        )
        assert.deepEqual(
            plain.charts.map((c) => c.level),
            ['1', '2', '5', '8+', '11'],
        )
        assert.deepEqual(
            plain.charts.map((c) => c.internalLevelValue),
            [undefined, 2, 5, 8.7, 11.4],
        )
    })

    it('labels utage charts with their kind', () => {
        assert.equal(find(catalog, '[協] Shared', '(宴) Shared').charts[0]?.label, '【宴】')
        assert.equal(find(catalog, '[協] Shared', '[協]Shared').charts[0]?.label, '【協】')
        assert.equal(find(catalog, '[協] Shared', '[協]Shared').type, 'utage')
    })

    it('falls back to the maidata and says so when zetaraku has no entry', () => {
        const guess = find(catalog, 'Guess')
        assert.equal(guess.type, undefined)
        assert.equal(guess.charts[0]?.internalLevelValue, undefined)
        assert.equal(guess.charts[0]?.level, '4')
        assert.match(report.find((r) => r.title === 'Guess')!.warnings.at(-1)!, /not in zetaraku/)
    })

    it('gives two utage entries with one title their own &inote_7 charts and names', () => {
        const utage = find(catalog, '[協] Shared', '(宴) Shared')
        const coop = find(catalog, '[協] Shared', '[協]Shared')
        assert.deepEqual(
            [utage, coop].map((s) => s.charts.map((c) => [c.inote, c.slot, c.level])),
            [[[7, 6, '*']], [[7, 6, '12?']]],
        )
        assert.notEqual(utage.songKey, coop.songKey)
        assert.notEqual(utage.charts[0]!.name, coop.charts[0]!.name)
        assert.ok(utage.charts[0]!.name.endsWith('-special'))
    })

    it('names levels after the difficulty', () => {
        const plain = find(catalog, 'Plain Song')
        assert.deepEqual(
            plain.charts.map((c) => c.name.replace(`${plain.songKey}-`, '')),
            ['easy', 'basic', 'advanced', 'expert', 'master'],
        )
    })

    it('takes the charts of a song with several levels by position, without &lv_N and without a warning', () => {
        const guess = report.find((r) => r.title === 'Guess')!
        assert.equal(guess.charts, 2)
        assert.deepEqual(
            guess.warnings.filter((w) => /slot|inote|chart/.test(w)),
            [],
        )
        assert.equal(report.find((r) => r.title === 'Plain Song')?.warnings.length, 0)
    })

    it('takes &inote_1 as the Easy chart, slot 0, before Basic, and counts it in the report without a warning', () => {
        const plain = find(catalog, 'Plain Song')
        const easy = plain.charts[0]!
        assert.equal(easy.slot, 0)
        assert.equal(easy.inote, 1)
        assert.equal(easy.level, '1')
        assert.deepEqual(easy.notes, { tap: 2, hold: 0, slide: 0, touch: 0, break: 0 })
        assert.ok(easy.contentHash && easy.notesHash)
        const row = report.find((r) => r.title === 'Plain Song')!
        assert.equal(row.charts, 5)
        assert.deepEqual(row.warnings, [])
    })
    it('gives the Easy chart nothing from zetaraku, which has no Easy sheets: no internal level, regions, official counts or diff', () => {
        const easy = find(catalog, 'Plain Song').charts[0]!
        assert.equal(easy.internalLevel, undefined)
        assert.equal(easy.internalLevelValue, undefined)
        assert.equal(easy.regions, undefined)
        assert.equal(easy.label, undefined)
        assert.equal(easy.officialNotes, undefined)
        assert.equal(easy.notesDiff, undefined)
    })
    it('counts the Easy chart as having no official counts in the notes check', async () => {
        const { notesCheck } = await ingestSample()
        const charts = catalog.songs.flatMap((s) => s.charts)
        assert.equal(notesCheck.exact + notesCheck.differs + notesCheck.noOfficial + notesCheck.unbuildable, charts.length)
        const { notesCheck: without } = await ingestPlain((text) => text.replace(/^&inote_1=.*\n/m, ''))
        assert.equal(notesCheck.noOfficial, without.noOfficial + 1)
        assert.equal(notesCheck.exact, without.exact)
    })
    it('reports what the first run should show', () => {
        const row = report.find((r) => r.title === 'おぐ')!
        assert.equal(row.track, 'track.ogg')
        assert.equal(row.demoSeek, undefined)
    })
})

/** Ingests the sample with Plain Song's maidata changed by `edit`, and its row's levels by `levels`. */
const ingestPlain = async (edit: (text: string) => string, levels?: (levels: (string | null)[]) => (string | null)[]) => {
    const inner = fixtureDrive()
    const drive: DriveSource = {
        listFolder: (id) => inner.listFolder(id),
        download: async (id) =>
            id === 'f-plain/maidata.txt' ? Buffer.from(edit((await inner.download(id)).toString('utf8'))) : inner.download(id),
    }
    const rows = (await sampleRows()).map((r) => (r.title === 'Plain Song' && levels ? { ...r, levels: levels(r.levels) } : r))
    const result = await ingestSongs(rows, undefined, {
        drive,
        sources: new SourceCache(new MemoryStore(), drive),
        zetaraku: await sampleZetaraku(),
    })
    return { ...result, plain: find(result.catalog, 'Plain Song'), warnings: result.report.find((r) => r.title === 'Plain Song')!.warnings }
}

describe('Easy charts', () => {
    it('leaves out an empty &inote_1', async () => {
        const { plain, warnings } = await ingestPlain((text) => text.replace(/^&inote_1=.*$/m, '&inote_1='))
        assert.deepEqual(
            plain.charts.map((c) => c.inote),
            [2, 3, 4, 5],
        )
        assert.deepEqual(warnings, [])
    })
    it('leaves out an Easy chart without &lv_1, and says so', async () => {
        const { plain, warnings } = await ingestPlain((text) => text.replace(/^&lv_1=.*\n/m, ''))
        assert.deepEqual(
            plain.charts.map((c) => c.inote),
            [2, 3, 4, 5],
        )
        assert.deepEqual(warnings, ['Easy (&inote_1): no &lv_1, so it is left out'])
    })
    it('takes the Easy level as written, even when it is not below Basic', async () => {
        const { plain } = await ingestPlain((text) => text.replace(/^&lv_1=.*$/m, '&lv_1= 2 +'))
        assert.deepEqual(
            plain.charts.map((c) => c.level),
            ['2+', '2', '5', '8+', '11'],
        )
    })
    it('takes the song designer for an Easy chart without its own', async () => {
        const { plain } = await ingestPlain((text) => text.replace(/^&des_1=.*\n/m, ''))
        assert.equal(plain.charts[0]?.designer, 'Song Designer')
    })
    it('hides an Easy chart the converter rejects, and says why', async () => {
        const { plain, warnings, notesCheck } = await ingestPlain((text) => text.replace(/^&inote_1=.*$/m, '&inote_1=(120){4}9,'))
        const easy = plain.charts[0]!
        assert.equal(easy.inote, 1)
        assert.match(easy.unbuildable ?? '', /9/)
        assert.equal(easy.notes, undefined)
        assert.equal(notesCheck.unbuildable, 1)
        assert.match(warnings.join('\n'), /^&inote_1: the converter cannot build it/m)
    })
    it('adds Easy to a song with Re:Master: six charts, Easy to Re:Master', async () => {
        const { plain } = await ingestPlain(
            (text) => `${text}&lv_6=12\n&inote_6=(120){4}1,2,3,\n`,
            (levels) => [...levels, '12'],
        )
        assert.deepEqual(
            plain.charts.map((c) => [c.slot, c.name.replace(`${plain.songKey}-`, '')]),
            [
                [0, 'easy'],
                [1, 'basic'],
                [2, 'advanced'],
                [3, 'expert'],
                [4, 'master'],
                [5, 'remaster'],
            ],
        )
    })
    it('takes the Easy chart for a song whose row leaves Basic out', async () => {
        const { plain } = await ingestPlain(
            (text) => text,
            (levels) => [null, ...levels.slice(1)],
        )
        assert.deepEqual(
            plain.charts.map((c) => c.inote),
            [1, 3, 4, 5],
        )
    })
    it('keeps the Easy chart with one song when two entries share the folder', async () => {
        const rows = await sampleRows()
        const plain = rows.find((r) => r.title === 'Plain Song')!
        const copy = { ...plain, zetarakuId: 'Plain Copy', title: 'Plain Copy', levels: [null, null, null, '11'] }
        const drive = fixtureDrive()
        const { catalog, report } = await ingestSongs([...rows, copy], undefined, {
            drive,
            sources: new SourceCache(new MemoryStore(), drive),
        })
        const owners = catalog.songs.filter((s) => s.folderId === plain.id && s.charts.some((c) => c.inote === 1))
        assert.deepEqual(
            owners.map((s) => s.title),
            ['Plain Song'],
        )
        assert.match(report.find((r) => r.title === 'Plain Copy')!.warnings.join(), /&inote_1 is the same chart as plain-song-/)
    })
})

/** Ingests the sample with [協] Shared's maidata (fixtures/drive/f-shared) changed by `edit`. */
const ingestShared = async (edit: (text: string) => string, rows?: (rows: SongRow[]) => SongRow[]) => {
    const inner = fixtureDrive()
    const drive: DriveSource = {
        listFolder: (id) => inner.listFolder(id),
        download: async (id) =>
            id === 'f-shared/maidata.txt' ? Buffer.from(edit((await inner.download(id)).toString('utf8'))) : inner.download(id),
    }
    const sample = await sampleRows()
    return ingestSongs(rows ? rows(sample) : sample, undefined, {
        drive,
        sources: new SourceCache(new MemoryStore(), drive),
        zetaraku: await sampleZetaraku(),
    })
}

describe('utage charts', () => {
    it('takes only &inote_7 from an utage folder, with no Easy chart from an &inote_1 beside it', async () => {
        const { catalog } = await ingestShared((text) => `&lv_1=1\n&inote_1=(120){4}1,\n&lv_2=12?\n&inote_2=(120){4}1,2,\n${text}`)
        assert.deepEqual(
            find(catalog, '[協] Shared', '[協]Shared').charts.map((c) => c.inote),
            [7],
        )
    })
    it('skips an utage song whose folder has no &inote_7, though it has another chart at its level, and says why', async () => {
        const { catalog, report } = await ingestShared((text) => text.replace('&lv_7=', '&lv_2=').replace('&inote_7=', '&inote_2='))
        assert.equal(
            catalog.songs.find((s) => s.zetarakuId === '[協]Shared'),
            undefined,
        )
        assert.deepEqual(report.find((r) => r.title === '[協] Shared' && r.songKey === '')?.warnings, ['skipped, no chart matched'])
    })
    it('takes &inote_7 when &lv_7 holds neither the level nor the kind, and says so', async () => {
        const { catalog, report } = await ingestShared((text) => text.replace('&lv_7=12?', '&lv_7=9'))
        const coop = find(catalog, '[協] Shared', '[協]Shared')
        assert.equal(coop.charts[0]?.inote, 7)
        assert.equal(coop.charts[0]?.level, '12?', "the row's level, not &lv_7")
        const row = report.find((r) => r.songKey === coop.songKey)!
        assert.ok(row.warnings.includes('level 12?: &lv_7 holds neither it nor the utage kind'), row.warnings.join('; '))
    })
    it('keeps a chart two utage entries share with the one rated higher, dropping the other', async () => {
        const { catalog, report } = await ingestShared(
            (text) => text,
            (rows) => rows.map((r) => (r.zetarakuId === '(宴) Shared' ? { ...r, id: 'f-shared' } : r)),
        )
        const shared = catalog.songs.filter((s) => s.folderId === 'f-shared')
        assert.deepEqual(
            shared.map((s) => [s.zetarakuId, s.charts.map((c) => c.inote)]),
            [['[協]Shared', [7]]],
        )
        const dropped = report.find((r) => r.warnings.some((w) => /same chart as/.test(w)))!
        assert.equal(dropped.charts, 0)
        assert.match(dropped.warnings.join(), /&inote_7 is the same chart as /)
    })
})

describe('entries that resolve to the same chart', () => {
    it('keep the chart with the higher rating and drop an entry left empty', async () => {
        const rows = await sampleRows()
        const plain = rows.find((r) => r.title === 'Plain Song')!
        const copy = { ...plain, zetarakuId: 'Plain Copy', title: 'Plain Copy', levels: [null, null, null, '11'] }
        const drive = fixtureDrive()
        const { catalog, report } = await ingestSongs([...rows, copy], undefined, {
            drive,
            sources: new SourceCache(new MemoryStore(), drive),
            zetaraku: await sampleZetaraku(),
        })
        assert.equal(
            catalog.songs.find((s) => s.title === 'Plain Copy'),
            undefined,
        )
        assert.equal(catalog.songs.find((s) => s.title === 'Plain Song')?.charts.length, 5)
        const row = report.find((r) => r.title === 'Plain Copy')!
        assert.equal(row.charts, 0)
        assert.match(row.warnings.join(), /same chart as plain-song-/)
    })

    it('warn about levels with no chart in the folder', async () => {
        const rows = (await sampleRows()).map((r) => (r.title === 'Guess' ? { ...r, levels: [...r.levels, '9', '12'] } : r))
        const drive = fixtureDrive()
        const { report } = await ingestSongs(rows, undefined, { drive, sources: new SourceCache(new MemoryStore(), drive) })
        assert.deepEqual(
            report.find((r) => r.title === 'Guess')!.warnings.filter((w) => /no chart in the folder/.test(w)),
            ['Expert (9): no chart in the folder', 'Master (12): no chart in the folder'],
        )
    })
})

describe('what ingest downloads', () => {
    it('fetches only the simai files, once each, and never a video or a track', async () => {
        const inner = fixtureDrive()
        const downloaded: string[] = []
        const drive: DriveSource = {
            listFolder: (id) => inner.listFolder(id),
            download: (id) => (downloaded.push(id), inner.download(id)),
        }
        const sources = new SourceCache(new MemoryStore(), drive)
        await ingestSongs(await sampleRows(), undefined, { drive, sources })
        assert.deepEqual(downloaded.sort(), [
            'f-banquet/maidata.txt',
            'f-guess/maidata.txt',
            'f-ogg/maidata.txt',
            'f-plain/maidata.txt',
            'f-shared/maidata.txt',
        ])
    })

    it('makes no Drive request on a second run and keeps names and dates', async () => {
        const first = await ingestSample(new Date('2026-11-18T00:00:00Z'))
        const second = await ingestSongs(await sampleRows(), undefined, {
            drive: first.drive,
            sources: first.sources,
            now: () => new Date('2026-12-01T00:00:00Z'),
            known: knownOf(first.catalog),
        })
        assert.equal(first.sources.downloads, 5)
        assert.deepEqual(
            second.catalog.songs.map((s) => s.songKey),
            first.catalog.songs.map((s) => s.songKey),
        )
        assert.deepEqual(
            second.catalog.songs.map((s) => s.addedAt),
            first.catalog.songs.map((s) => s.addedAt),
        )
        assert.equal(second.catalog.generatedAt, '2026-12-01T00:00:00.000Z')
    })

    it('downloads again with refresh', async () => {
        const first = await ingestSample()
        const sources = new SourceCache(first.store, first.drive, true)
        await ingestSongs(await sampleRows(), first.catalog, { drive: first.drive, sources })
        assert.equal(sources.downloads, 5)
    })
})

describe('song keys from the songs the database knows', async () => {
    const first = await ingestSample(new Date('2026-11-18T00:00:00Z'))
    const later = () => new Date('2026-12-01T00:00:00Z')
    const run = async (known: KnownSong[] | undefined, options: { rows?: SongRow[]; previous?: Catalog; drive?: DriveSource } = {}) => {
        const drive = options.drive ?? first.drive
        // A refusing drive gets an empty cache, so every download is tried.
        const store = options.drive ? new MemoryStore() : first.store
        return ingestSongs(options.rows ?? (await sampleRows()), options.previous, {
            drive,
            sources: new SourceCache(store, drive),
            now: later,
            known,
        })
    }
    const plainKey = find(first.catalog, 'Plain Song').songKey
    /** The known songs, with Plain Song's entry changed. */
    const knownWithPlain = (change: Partial<KnownSong>) =>
        knownOf(first.catalog).map((k) => (k.songKey === plainKey ? { ...k, ...change } : k))

    it('keeps the key of a song whose romanized title changed, which a song not known gets from its title', async () => {
        const rows = (await sampleRows()).map((r) => (r.title === 'Plain Song' ? { ...r, romanizedTitle: 'Simple Tune' } : r))
        assert.equal(find((await run(knownOf(first.catalog), { rows })).catalog, 'Plain Song').songKey, plainKey)
        assert.match(find((await run(undefined, { rows })).catalog, 'Plain Song').songKey, /^simple-tune-[0-9a-f]{8}$/)
    })

    it('matches a song moved to another folder by its zetaraku id and title', async () => {
        const { catalog } = await run(knownWithPlain({ songKey: 'plain-kept', folderId: 'f-old' }))
        assert.equal(find(catalog, 'Plain Song').songKey, 'plain-kept')
        assert.ok(find(catalog, 'Plain Song').charts.every((c) => c.name.startsWith('plain-kept-')))
    })

    it('matches a renamed song by its folder and zetaraku id', async () => {
        const { catalog } = await run(knownWithPlain({ songKey: 'plain-kept', title: 'Plain Song (old title)' }))
        assert.equal(find(catalog, 'Plain Song').songKey, 'plain-kept')
    })

    it('gives two entries with one title their own known keys', async () => {
        const known = knownOf(first.catalog).map((k) => (k.title === '[協] Shared' ? { ...k, songKey: `kept-${k.zetarakuId}` } : k))
        const { catalog } = await run(known)
        assert.equal(find(catalog, '[協] Shared', '(宴) Shared').songKey, 'kept-(宴) Shared')
        assert.equal(find(catalog, '[協] Shared', '[協]Shared').songKey, 'kept-[協]Shared')
    })

    it('keeps the added date of a known song missing from the previous catalog', async () => {
        const previous = { ...first.catalog, songs: first.catalog.songs.filter((s) => s.songKey !== plainKey) }
        const { catalog } = await run(knownWithPlain({ addedAt: '2026-01-02T00:00:00.000Z' }), { previous })
        assert.equal(find(catalog, 'Plain Song').addedAt, '2026-01-02T00:00:00.000Z')
    })

    it('matches nothing without known songs, even with a previous catalog', async () => {
        const previous = structuredClone(first.catalog)
        Object.assign(
            previous.songs.find((s) => s.songKey === plainKey)!,
            { songKey: 'plain-old', addedAt: '2026-01-02T00:00:00.000Z' },
        )
        const plain = find((await run(undefined, { previous })).catalog, 'Plain Song')
        assert.deepEqual([plain.songKey, plain.addedAt], [plainKey, later().toISOString()])
    })

    it('keeps the previous entry under the known key when a download fails, and skips a song with none', async () => {
        const refusing: DriveSource = {
            listFolder: (id) => first.drive.listFolder(id),
            download: () => Promise.reject(new DriveError('HTTP 500', false)),
        }
        const rows = (await sampleRows()).filter((r) => r.title === 'Plain Song' || r.title === 'Guess')
        const guessKey = find(first.catalog, 'Guess').songKey
        const previous = structuredClone(first.catalog)
        previous.songs.find((s) => s.songKey === plainKey)!.songKey = 'plain-kept'
        const known = knownWithPlain({ songKey: 'plain-kept' }).map((k) => (k.songKey === guessKey ? { ...k, songKey: 'guess-kept' } : k))
        const { catalog, report } = await run(known, { rows, previous, drive: refusing })
        assert.deepEqual(
            catalog.songs.map((s) => s.songKey),
            ['plain-kept'],
        )
        assert.match(report.find((r) => r.title === 'Guess')!.warnings.join(), /^skipped, maidata.txt download failed/)
    })
})

describe('ingest with zetaraku covers and levels', async () => {
    const data = await readJson<ZetarakuData>('zetaraku.sample.json')
    data.songs.push({
        songId: 'No Cover',
        title: 'No Cover',
        category: 'Test Category',
        bpm: null,
        version: 'Version One',
        imageName: 'no-cover.png',
        sheets: [{ type: 'std', difficulty: 'basic', level: '1', internalLevel: null, internalLevelValue: 1.2, version: 'Version One' }],
    })
    const drive = fixtureDrive()
    const sources = new SourceCache(new MemoryStore(), drive)
    const { catalog, report } = await ingestSongs(await sampleRows(), undefined, { drive, sources, zetaraku: indexZetaraku(data) })

    it('keeps a folder with no bg image when zetaraku has a cover, and says so', () => {
        const song = catalog.songs.find((s) => s.title === 'No Cover')!
        assert.equal(song.files.cover, undefined)
        assert.equal(song.imageName, 'no-cover.png')
        assert.match(report.find((r) => r.title === 'No Cover')!.warnings.join(), /cover from zetaraku/)
    })
    it('keeps the measured internal level apart from the estimate', () => {
        const plain = catalog.songs.find((s) => s.title === 'Plain Song')!
        assert.deepEqual(
            plain.charts.map((c) => c.internalLevel),
            [undefined, undefined, undefined, undefined, '11.4'],
        )
        assert.equal(catalog.songs.find((s) => s.title === 'No Cover')!.charts[0]!.internalLevelValue, 1.2)
    })
    it('ignores zetaraku level * and its internal 0', () => {
        const [chart] = catalog.songs.find((s) => s.zetarakuId === '(宴) Shared')!.charts
        assert.equal(chart!.level, '*')
        assert.equal(chart!.internalLevelValue, undefined)
        assert.equal(catalog.songs.find((s) => s.zetarakuId === '[協]Shared')!.charts[0]!.internalLevelValue, 12)
    })
})
