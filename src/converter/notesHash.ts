// Board versions: a level's notes, hashed so a board changes only when what the player has to do changes.
import { createHash } from 'node:crypto'

import { isArchetype } from './archetypes.js'
import { scoreRule } from './notes.js'

export type LevelEntity = {
    name?: string
    archetype: string
    data?: { name: string; value?: number; ref?: string }[]
}

export type LevelEntities = { entities: LevelEntity[] }

/** Fields that change how a note looks, not what the player has to do. */
export const COSMETIC_FIELDS: ReadonlySet<string> = new Set(['firework', 'speed', 'hasCustomRotation', 'rotateSpeed'])

/** The engine's `is_scored`, from the generated scoring rules (scoring.generated.ts). */
export const isScoredArchetype = (archetype: string) => isArchetype(archetype) && scoreRule(archetype).scored

const round = (value: number) => String(Math.round(value * 1e6) / 1e6)

const numberOf = (entity: LevelEntity, field: string) => entity.data?.find((d) => d.name === field)?.value ?? 0

/**
 * SHA-1 of what the player has to do: every scored note with its own fields, the star and slide path behind a
 * slide, the touch group, and the tempo that matters. Names, entity order, cosmetic fields, the count-in, the
 * audio offset and each-lines do not change it.
 */
export const notesHash = (level: LevelEntities, isScored: (archetype: string) => boolean = isScoredArchetype) => {
    const entities = level.entities
    const byName = new Map(entities.flatMap((e) => (e.name === undefined ? [] : [[e.name, e] as const])))

    const target = (entity: LevelEntity, field: string) => {
        const name = entity.data?.find((d) => d.name === field)?.ref
        return name === undefined ? undefined : byName.get(name)
    }

    const own = (entity: LevelEntity) => {
        const fields = (entity.data ?? [])
            .filter((d) => d.ref === undefined && d.value !== undefined && !COSMETIC_FIELDS.has(d.name))
            .map((d) => `${d.name}=${round(d.value as number)}`)
            .sort()
        return `${entity.archetype}{${fields.join(',')}}`
    }

    const previousSegments = (entity: LevelEntity) => {
        const segments: LevelEntity[] = []
        for (let s = target(entity, 'prevSlide'); s && segments.length < entities.length; s = target(s, 'prevSlide')) {
            segments.push(s)
        }
        return segments
    }

    const records: string[] = []
    let lastEnd = Number.NEGATIVE_INFINITY
    for (const entity of entities) {
        if (!isScored(entity.archetype)) continue
        const parts = [own(entity)]
        const head = target(entity, 'headNote')
        if (head) parts.push(`head:${own(head)}`)
        const group = target(entity, 'group')
        if (group) parts.push(`group:${own(group)}`)
        const segments = previousSegments(entity)
        for (const segment of segments) parts.push(`prev:${own(segment)}`)
        records.push(parts.join('|'))

        const slides = [entity, ...segments].reduce((sum, s) => sum + numberOf(s, 'slideDuration'), 0)
        lastEnd = Math.max(
            lastEnd,
            numberOf(entity, '#BEAT') + numberOf(entity, 'holdDuration') + numberOf(entity, 'waitDuration') + slides,
        )
    }

    const changes = entities
        .filter((e) => e.archetype === '#BPM_CHANGE')
        .map((e) => ({ beat: numberOf(e, '#BEAT'), bpm: numberOf(e, '#BPM') }))
        .sort((a, b) => a.beat - b.beat)
    const tempo: { beat: number; bpm: number }[] = []
    for (const change of changes) {
        if (tempo.length > 0 && change.beat > lastEnd) break
        const last = tempo.at(-1)
        if (last && last.beat === change.beat) tempo.pop()
        if (tempo.at(-1)?.bpm === change.bpm) continue
        tempo.push(change)
    }

    const text = [
        'notes-hash-v1',
        tempo.map((t) => `${round(t.beat)}@${round(t.bpm)}`).join(','),
        ...records.sort(),
    ].join('\n')
    return createHash('sha1').update(text).digest('hex')
}
