import type { Catalog } from '../catalog/schema.js'
import type { Builders } from '../files/builders.js'
import { type BuildRequest, dataKey, objectName } from '../files/keys.js'
import { readAll } from '../files/sources.js'
import type { ObjectStore } from '../storage/objectStore.js'
import type { ServedLevel } from './results.js'

/** The level data under a key: as stored, else built from the catalog's key index (and stored). */
export const levelDataFrom =
    (store: ObjectStore, index: () => ReadonlyMap<string, BuildRequest>, builders: Pick<Builders, 'data'>) =>
    async (key: string): Promise<Buffer | undefined> => {
        const name = objectName('level_data', key)
        const stored = await store.get(name)
        if (stored) return readAll(stored.stream)
        const request = index().get(name)
        if (!request) return undefined
        const built = await builders.data(request)
        await store.put(name, built.body, { contentType: built.contentType })
        return built.body
    }

/** A level as a catalog serves it: its data key and notes hash, or undefined when it does not build. */
export const servedLevelIn =
    (catalog: () => Catalog) =>
    (levelName: string): ServedLevel | undefined => {
        for (const song of catalog().songs) {
            const chart = song.charts.find((c) => c.name === levelName)
            if (chart)
                return !chart.unbuildable && chart.notesHash ? { dataKey: dataKey(song, chart), notesHash: chart.notesHash } : undefined
        }
        return undefined
    }
