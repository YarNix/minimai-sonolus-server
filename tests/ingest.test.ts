import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SourceCache } from '../src/files/sources.js'
import { ingestSongs } from '../src/ingest/ingest.js'
import type { DriveSource } from '../src/drive/source.js'
import { MemoryStore } from '../src/storage/memoryStore.js'
import { indexZetaraku, type ZetarakuData } from '../src/catalog/zetaraku.js'
import { fixtureDrive, ingestSample, readJson, sampleRows, sampleZetaraku } from './support.js'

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
        const ogg = find(catalog, 'おぐ')
        assert.equal(ogg.type, 'dx')
        assert.equal(ogg.version, 'Two+')
        assert.equal(ogg.bpm, undefined)
        assert.equal(plain.files.track.ext, 'mp3')
        assert.equal(find(catalog, 'おぐ').files.track.ext, 'ogg')
    })

    it('matches each chart to its &inote_N and designer', () => {
        const plain = find(catalog, 'Plain Song')
        assert.deepEqual(plain.charts.map((c) => c.inote), [2, 3, 4, 5])
        assert.deepEqual(plain.charts.map((c) => c.designer), ['Song Designer', 'Song Designer', 'Song Designer', 'Master Maker'])
        assert.deepEqual(plain.charts.map((c) => c.level), ['2', '5', '8+', '11'])
        assert.deepEqual(plain.charts.map((c) => c.internalLevelValue), [2, 5, 8.7, 11.4])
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

    it('gives two entries that share a folder their own charts and names', () => {
        const utage = find(catalog, '[協] Shared', '(宴) Shared')
        const coop = find(catalog, '[協] Shared', '[協]Shared')
        assert.equal(utage.charts[0]?.inote, 1)
        assert.equal(coop.charts[0]?.inote, 2)
        assert.notEqual(utage.songKey, coop.songKey)
        assert.ok(utage.charts[0].name.endsWith('-special'))
    })

    it('names levels after the difficulty', () => {
        const plain = find(catalog, 'Plain Song')
        assert.deepEqual(plain.charts.map((c) => c.name.replace(`${plain.songKey}-`, '')), ['basic', 'advanced', 'expert', 'master'])
    })

    it('takes the charts of a song with several levels by position, without &lv_N and without a warning', () => {
        const guess = report.find((r) => r.title === 'Guess')!
        assert.equal(guess.charts, 2)
        assert.deepEqual(guess.warnings.filter((w) => /slot|inote|chart/.test(w)), [])
        assert.equal(report.find((r) => r.title === 'Plain Song')?.warnings.length, 0)
    })

    it('reports what the first run should show', () => {
        const row = report.find((r) => r.title === 'おぐ')!
        assert.equal(row.track, 'track.ogg')
        assert.equal(row.demoSeek, undefined)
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
        assert.equal(catalog.songs.find((s) => s.title === 'Plain Copy'), undefined)
        assert.equal(catalog.songs.find((s) => s.title === 'Plain Song')?.charts.length, 4)
        const row = report.find((r) => r.title === 'Plain Copy')!
        assert.equal(row.charts, 0)
        assert.match(row.warnings.join(), /same chart as plain-song-/)
    })

    it('warn about levels with no chart in the folder', async () => {
        const rows = (await sampleRows()).map((r) => (r.title === 'Guess' ? { ...r, levels: [...r.levels, '9', '12'] } : r))
        const drive = fixtureDrive()
        const { report } = await ingestSongs(rows, undefined, { drive, sources: new SourceCache(new MemoryStore(), drive) })
        assert.deepEqual(report.find((r) => r.title === 'Guess')!.warnings.filter((w) => /no chart in the folder/.test(w)), [
            'Expert (9): no chart in the folder',
            'Master (12): no chart in the folder',
        ])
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
        assert.deepEqual(downloaded.sort(), ['f-guess/maidata.txt', 'f-ogg/maidata.txt', 'f-plain/maidata.txt', 'f-shared/maidata.txt'])
    })

    it('makes no Drive request on a second run and keeps names and dates', async () => {
        const first = await ingestSample(new Date('2026-11-18T00:00:00Z'))
        const second = await ingestSongs(await sampleRows(), first.catalog, {
            drive: first.drive,
            sources: first.sources,
            now: () => new Date('2026-12-01T00:00:00Z'),
        })
        assert.equal(first.sources.downloads, 4)
        assert.deepEqual(second.catalog.songs.map((s) => s.songKey), first.catalog.songs.map((s) => s.songKey))
        assert.deepEqual(second.catalog.songs.map((s) => s.addedAt), first.catalog.songs.map((s) => s.addedAt))
        assert.equal(second.catalog.generatedAt, '2026-12-01T00:00:00.000Z')
    })

    it('downloads again with refresh', async () => {
        const first = await ingestSample()
        const sources = new SourceCache(first.store, first.drive, true)
        await ingestSongs(await sampleRows(), first.catalog, { drive: first.drive, sources })
        assert.equal(sources.downloads, 4)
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
        assert.deepEqual(plain.charts.map((c) => c.internalLevel), [undefined, undefined, undefined, '11.4'])
        assert.equal(catalog.songs.find((s) => s.title === 'No Cover')!.charts[0]!.internalLevelValue, 1.2)
    })
    it('ignores zetaraku level * and its internal 0', () => {
        const [chart] = catalog.songs.find((s) => s.zetarakuId === '(宴) Shared')!.charts
        assert.equal(chart!.level, '*')
        assert.equal(chart!.internalLevelValue, undefined)
        assert.equal(catalog.songs.find((s) => s.zetarakuId === '[協]Shared')!.charts[0]!.internalLevelValue, 12)
    })
})
