import { readFile } from 'node:fs/promises'

import { type Catalog, SCHEMA_VERSION } from './schema.js'

export const validateCatalog = (catalog: Catalog) => {
    const errors: string[] = []
    if (catalog.schemaVersion !== SCHEMA_VERSION)
        errors.push(`schemaVersion ${String(catalog.schemaVersion)}, expected ${String(SCHEMA_VERSION)}: run npm run ingest again`)
    const names = new Set<string>()
    const keys = new Set<string>()
    for (const song of catalog.songs) {
        if (keys.has(song.songKey)) errors.push(`duplicate songKey ${song.songKey}`)
        keys.add(song.songKey)
        for (const chart of song.charts) {
            if (names.has(chart.name)) errors.push(`duplicate level name ${chart.name}`)
            names.add(chart.name)
            if (!/^[a-z0-9-]{1,80}$/.test(chart.name)) errors.push(`level name not URL-safe: ${chart.name}`)
        }
    }
    return errors
}

export const loadCatalog = async (path: string): Promise<Catalog> => {
    const catalog = JSON.parse(await readFile(path, 'utf8')) as Catalog
    const errors = validateCatalog(catalog)
    if (errors.length > 0) throw new Error(`${path}: ${errors.slice(0, 5).join('; ')}`)
    return catalog
}
