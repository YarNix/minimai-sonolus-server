import { fileURLToPath } from 'node:url'

import type { Srl } from '@sonolus/core'
import type { EngineItemModel } from '@sonolus/express'
import { packPath as freePackPath } from '@sonolus/free-pack'
import { databaseEngineItem } from 'sonolus-minimai-engine'

import type { EngineDefaults } from '../config.js'

const engineFile = (name: string) => fileURLToPath(import.meta.resolve(`sonolus-minimai-engine/${name}`))

const RESOURCE_TYPES = ['skin', 'background', 'effect', 'particle'] as const

type Named = { items: { name: string }[] }
/** The parts of a Sonolus instance this needs, whatever its forms. */
type Target = { load(path: string): void; add(data: string): Srl; engine: { items: EngineItemModel[] } } & Record<
    (typeof RESOURCE_TYPES)[number],
    Named
>

/** Keeps the first item of each name. */
const dedupe = (group: Named) => {
    const seen = new Set<string>()
    group.items.splice(0, group.items.length, ...group.items.filter((item) => !seen.has(item.name) && seen.add(item.name)))
}

/**
 * Our pack, then @sonolus/free-pack's generic items (pixel, darkblue, 8bit, ...) where ours has none of that name,
 * then the engine from its package with `defaults`. A pack's own engine of the same name gives way to the package's.
 */
export const installItems = (sonolus: Target, packDir: string, defaults: EngineDefaults) => {
    sonolus.load(packDir)
    sonolus.load(freePackPath)
    for (const type of RESOURCE_TYPES) dedupe(sonolus[type])
    dedupe(sonolus.engine)

    for (const type of RESOURCE_TYPES) {
        if (!sonolus[type].items.some((item) => item.name === defaults[type]))
            throw new Error(`sonolus.engine.${type}: no ${type} named ${defaults[type]} in the packs`)
    }

    const packEngine = sonolus.engine.items.findIndex((item) => item.name === databaseEngineItem.name)
    if (packEngine >= 0) sonolus.engine.items.splice(packEngine, 1)
    sonolus.engine.items.unshift({
        ...databaseEngineItem,
        ...defaults,
        tags: [],
        thumbnail: sonolus.add(engineFile('EngineThumbnail')),
        playData: sonolus.add(engineFile('EnginePlayData')),
        watchData: sonolus.add(engineFile('EngineWatchData')),
        previewData: sonolus.add(engineFile('EnginePreviewData')),
        tutorialData: sonolus.add(engineFile('EngineTutorialData')),
        rom: sonolus.add(engineFile('EngineRom')),
        configuration: sonolus.add(engineFile('EngineConfiguration')),
    })
}

/** The server's own image, the engine's thumbnail, for items that have none. */
export const serverThumbnail = (sonolus: { engine: { items: EngineItemModel[] } }): Srl | undefined =>
    sonolus.engine.items.find((item) => item.name === databaseEngineItem.name)?.thumbnail
