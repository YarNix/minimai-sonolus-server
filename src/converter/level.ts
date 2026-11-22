// Port of the simai path of minimai/level_builder.py, serialized as Sonolus.py's build_level_data does.
import {
    DEFAULT_BPM,
    SimaiError,
    type SimaiGroup,
    type SimaiSegment,
    SimaiState,
    buttonShift,
    parseMaidata,
    pyFloat,
    readMaidata,
} from './simai.js'

import {
    type AnyEntity,
    Entity,
    type EntityOf,
    type HoldName,
    SENSORS as ENGINE_SENSORS,
    type SlideName,
    TRACKS as ENGINE_TRACKS,
    type TapName,
    type TouchHoldName,
    type TouchName,
    archetypeNamed,
    isHold,
    isSlide,
    isTap,
    isTouch,
    isTouchHold,
    makeEntity,
} from './archetypes.js'

// Engine enums (minimai/lib, generated), looked up by the names simai parsing builds

const SENSORS: Readonly<Record<string, number>> = ENGINE_SENSORS
const TRACKS: Readonly<Record<string, number>> = ENGINE_TRACKS

/** ``button_mirror(source, Sensor.A1)``. */
const mirror = (source: number) => buttonShift(1, -(source - 1))

/** Where a track ends, given its end for a slide from button 1 before mirroring (`TrackArg.end`). */
const slideEndButton = (end: number, start: number, mirrored: boolean) => buttonShift(mirrored ? mirror(end) : end, start - 1)

/** Ends from button 1: across for a zig-zag and a Wi-Fi's middle track, a Wi-Fi's left and right ones beside it. */
const ACROSS = 5
const WIFI_LEFT_END = 6
const WIFI_RIGHT_END = 4

// Archetype names (checked against the engine's archetypes)

/** ``Normal`` only when nothing else names the kind: NormalTapNote, ExTapNote, DoubleStarNote. */
const kindName = (prefix: string, ex: boolean, each: boolean, brk: boolean, suffix: string) =>
    `${ex ? 'Ex' : ''}${brk ? 'Break' : each ? 'Each' : ex || prefix === 'DoubleStar' ? '' : 'Normal'}${prefix}${suffix}`

/** Break overrides each; ``double`` only with ``star``. */
const noteArchetype = (star: boolean, double: boolean, ex: boolean, each: boolean, brk: boolean) =>
    archetypeNamed(kindName(star ? (double ? 'DoubleStar' : 'Star') : 'Tap', ex, each, brk, 'Note'), isTap)
const holdArchetype = (ex: boolean, each: boolean, brk: boolean) => archetypeNamed(kindName('Hold', ex, each, brk, 'Note'), isHold)
const touchArchetype = (ex: boolean, each: boolean, brk: boolean) => archetypeNamed(kindName('Touch', ex, each, brk, 'Note'), isTouch)
const touchHoldArchetype = (ex: boolean, each: boolean, brk: boolean) =>
    archetypeNamed(kindName('TouchHold', ex, each, brk, 'Note'), isTouchHold)
const slideArchetype = (each: boolean, brk: boolean, wifi: boolean) =>
    archetypeNamed(`${brk ? 'Break' : each ? 'Each' : 'Normal'}${wifi ? 'Wifi' : ''}SlideNote`, isSlide)

/** Every archetype name the builder can make, each checked against the engine (for tests). */
export const buildableArchetypes = () => {
    const flags = [false, true]
    const names = new Set<string>(['#BPM_CHANGE', 'Initialization', 'EachLine', 'ConnSlideNote', 'ConnWifiSlideNote'])
    for (const ex of flags)
        for (const each of flags)
            for (const brk of flags) {
                for (const star of flags) for (const double of flags) if (star || !double) names.add(noteArchetype(star, double, ex, each, brk))
                names.add(holdArchetype(ex, each, brk))
                names.add(touchArchetype(ex, each, brk))
                names.add(touchHoldArchetype(ex, each, brk))
                for (const wifi of flags) if (!ex) names.add(slideArchetype(each, brk, wifi))
            }
    return names
}

// Slide tracks

type TrackArg = {
    track: number
    mirrored: boolean
    /** The end button for a slide from button 1, before mirroring. */
    end: number
    subTracks: [TrackArg[] | null, TrackArg[] | null] | null
    slideSeconds: number | null
    firework: boolean
}

const UPPER_HALF = [7, 8, 1, 2]

const relativeButton = (start: number, end: number) => buttonShift(end, 1 - start)

/** The track, whether it is mirrored, and its end from button 1. */
const simaiTrack = (shape: string, start: number, end: number, turn: number | null): [number, boolean, number] => {
    const rel = relativeButton(start, end)
    const pick = (prefix: string, key: number, mirrored: boolean): [number, boolean, number] => {
        const track = TRACKS[`${prefix}_${key}`]
        if (track === undefined) throw new SimaiError(`'${prefix}_${key}'`)
        return [track, mirrored, key]
    }
    switch (shape) {
        case '-':
            if (rel < 3 || rel > 7) throw new SimaiError(`Invalid '-' slide ${start}-${end}`)
            return rel <= 5 ? pick('LINE', rel, false) : pick('LINE', mirror(rel), true)
        case '>':
            return UPPER_HALF.includes(start) ? pick('CIRCLE', rel, false) : pick('CIRCLE', mirror(rel), true)
        case '<':
            return !UPPER_HALF.includes(start) ? pick('CIRCLE', rel, false) : pick('CIRCLE', mirror(rel), true)
        case '^':
            if (rel === 1 || rel === 5) throw new SimaiError(`Invalid '^' slide ${start}^${end}`)
            return rel < 5 ? pick('CIRCLE', rel, false) : pick('CIRCLE', mirror(rel), true)
        case 'v':
            if (rel === 5) throw new SimaiError(`Invalid 'v' slide ${start}v${end}`)
            return rel < 5 ? pick('CENTER', rel, false) : pick('CENTER', mirror(rel), true)
        case 'pp':
            return pick('LOOP_OUT', rel, false)
        case 'qq':
            return pick('LOOP_OUT', mirror(rel), true)
        case 'p':
            return pick('LOOP_IN', rel, false)
        case 'q':
            return pick('LOOP_IN', mirror(rel), true)
        case 's':
        case 'z':
            if (rel !== 5) throw new SimaiError(`Invalid '${shape}' slide ${start}${shape}${end}`)
            return [TRACKS.ZIG_ZAG!, shape === 'z', ACROSS]
        case 'w':
            if (rel !== 5) throw new SimaiError(`Invalid 'w' slide ${start}w${end}`)
            return [TRACKS.FAN!, false, ACROSS]
        case 'V': {
            const turnRel = relativeButton(start, turn!)
            if (turnRel === 7 && rel >= 2 && rel <= 5) return pick('REFLECT', rel, false)
            if (turnRel === 3 && rel >= 5) return pick('REFLECT', mirror(rel), true)
            throw new SimaiError(`Invalid 'V' slide ${start}V${turn}${end}`)
        }
    }
    throw new SimaiError(`Unknown slide shape '${shape}'`)
}

const simaiTrackArgs = (segments: SimaiSegment[]): TrackArg[] =>
    segments.map((segment) => {
        const [track, mirrored, end] = simaiTrack(segment.shape, segment.start, segment.end, segment.turn)
        const branches = segment.branches
        return {
            track,
            mirrored,
            end,
            slideSeconds: segment.length ? segment.length.seconds : null,
            firework: segment.firework,
            subTracks:
                (branches[0]?.length ?? 0) > 0 || (branches[1]?.length ?? 0) > 0
                    ? [branches[0]?.length ? simaiTrackArgs(branches[0]) : null, branches[1]?.length ? simaiTrackArgs(branches[1]) : null]
                    : null,
        }
    })

const usesSeconds = (args: TrackArg[]): boolean =>
    args.some((arg) => arg.slideSeconds !== null || (arg.subTracks ?? []).some((sub) => sub !== null && usesSeconds(sub)))

// Tempo

class TempoMap {
    beats: number[]
    bpms: number[]
    times: number[] = [0]

    constructor(changes: [number, number][]) {
        const points = new Map<number, number>()
        for (const [beat, bpm] of [...changes].sort((a, b) => a[0] - b[0])) points.set(beat, bpm)
        if (points.size === 0) points.set(0, DEFAULT_BPM)
        this.beats = [...points.keys()].sort((a, b) => a - b)
        this.bpms = this.beats.map((beat) => points.get(beat)!)
        for (let i = 1; i < this.beats.length; i++) {
            this.times.push(this.times.at(-1)! + ((this.beats[i]! - this.beats[i - 1]!) * 60) / this.bpms[i - 1]!)
        }
    }

    private segmentBy(values: number[], value: number) {
        let index = 0
        while (index + 1 < values.length && values[index + 1]! <= value) index++
        return index
    }

    beatToTime(beat: number) {
        const i = this.segmentBy(this.beats, beat)
        return this.times[i]! + ((beat - this.beats[i]!) * 60) / this.bpms[i]!
    }

    timeToBeat(time: number) {
        const i = this.segmentBy(this.times, time)
        return this.beats[i]! + ((time - this.times[i]!) * this.bpms[i]!) / 60
    }
}

// Touch groups

const sensorAt = (group: string, index: number) => `${group}${buttonShift(1, index - 1)}`

const SENSOR_NEIGHBORS = new Map<string, string[]>([['C', [1, 2, 3, 4, 5, 6, 7, 8].map((i) => sensorAt('B', i))]])
for (let i = 1; i <= 8; i++) {
    SENSOR_NEIGHBORS.set(sensorAt('A', i), [sensorAt('D', i), sensorAt('D', i + 1), sensorAt('E', i), sensorAt('E', i + 1), sensorAt('B', i)])
    SENSOR_NEIGHBORS.set(sensorAt('D', i), [sensorAt('A', i), sensorAt('A', i - 1), sensorAt('E', i)])
    SENSOR_NEIGHBORS.set(sensorAt('E', i), [sensorAt('D', i), sensorAt('A', i), sensorAt('A', i - 1), sensorAt('B', i), sensorAt('B', i - 1)])
    SENSOR_NEIGHBORS.set(sensorAt('B', i), [sensorAt('E', i), sensorAt('E', i + 1), sensorAt('B', i - 1), sensorAt('B', i + 1), sensorAt('A', i), 'C'])
}

type Touch = { entity: EntityOf<TouchName>; sensor: string; isHold: false } | { entity: EntityOf<TouchHoldName>; sensor: string; isHold: true }

const groupTouches = (members: Touch[]) => {
    let sensors: string[] = []
    for (const m of members) if (!sensors.includes(m.sensor)) sensors.push(m.sensor)
    const groups: Touch[][] = []
    while (sensors.length > 0) {
        const groupSensors = [sensors[0]!]
        for (let k = 0; k < groupSensors.length; k++) {
            const neighbors = SENSOR_NEIGHBORS.get(groupSensors[k]!)!
            for (const sensor of sensors) if (!groupSensors.includes(sensor) && neighbors.includes(sensor)) groupSensors.push(sensor)
        }
        sensors = sensors.filter((s) => !groupSensors.includes(s))
        groups.push(members.filter((m) => groupSensors.includes(m.sensor)))
    }
    return groups
}

// Builder

type SlideEntity = EntityOf<SlideName | 'ConnSlideNote' | 'ConnWifiSlideNote'>
type PendingHold = { entity: EntityOf<HoldName | TouchHoldName>; beat: number; seconds: number }
type PendingSlide = { beat: number; waitBeats: number | null; waitSeconds: number | null; segments: [SlideEntity, number | null, number][] }

const isButtonNote = (e: AnyEntity): e is EntityOf<TapName | HoldName> => isTap(e.archetype) || isHold(e.archetype)
const isTouchNote = (e: AnyEntity): e is EntityOf<TouchName | TouchHoldName> => isTouch(e.archetype) || isTouchHold(e.archetype)
const isBpmChange = (e: AnyEntity): e is EntityOf<'#BPM_CHANGE'> => e.archetype === '#BPM_CHANGE'

export class LevelBuilder {
    bpm: number | null = null
    entities: AnyEntity[] = []
    private touches = new Map<AnyEntity, Touch>()
    private pendingHolds: PendingHold[] = []
    private pendingSlides: PendingSlide[] = []

    private ensureBpm() {
        if (this.bpm === null) {
            this.bpm = DEFAULT_BPM
            this.entities.push(makeEntity('#BPM_CHANGE', { '#BEAT': 0, '#BPM': DEFAULT_BPM }))
        }
    }

    /** `warnings` gets the parser's warnings (text read with a part ignored). */
    parseMaidata(text: string, chart: number | string, warnings?: string[]) {
        const parsed = parseMaidata(text, chart, new SimaiState())
        warnings?.push(...parsed.state.warnings)
        for (const event of parsed.events) {
            if (event.type === 'group') {
                this.emitGroup(event)
            } else {
                this.bpm = event.bpm
                this.entities.push(makeEntity('#BPM_CHANGE', { '#BEAT': event.beat, '#BPM': event.bpm }))
            }
        }
        return parsed.maidata
    }

    private emitGroup(group: SimaiGroup) {
        const notes = group.notes
        const eachHead = notes.filter((n) => !(n.kind === 'slide' && n.headless)).length > 1
        const slideButtons = notes.flatMap((n) => (n.kind === 'slide' ? n.slides.map(() => n.button) : []))
        const eachSlide = slideButtons.length > 1

        for (const parsed of notes) {
            if (parsed.kind === 'touch') {
                if (parsed.hold) {
                    this.emitTouchHold(touchHoldArchetype(parsed.ex, eachHead, parsed.brk), parsed.sensor, parsed.length?.seconds ?? null, parsed.firework, group.beat)
                } else {
                    this.emitTouch(touchArchetype(parsed.ex, eachHead, parsed.brk), parsed.sensor, parsed.firework, group.beat)
                }
            } else if (parsed.kind === 'hold') {
                this.emitHold(holdArchetype(parsed.ex, eachHead, parsed.brk), parsed.button, parsed.length?.seconds ?? null, parsed.firework, group.beat)
            } else if (parsed.kind === 'tap') {
                const rotation = parsed.starRotate ? null : parsed.star ? 0 : null
                this.emitNote(noteArchetype(parsed.star, false, parsed.ex, eachHead, parsed.brk), parsed.button, rotation, parsed.firework, group.beat)
            } else {
                const double = slideButtons.filter((b) => b === parsed.button).length > 1
                const head = noteArchetype(!parsed.tapHead, double, parsed.ex, eachHead, parsed.brk)
                parsed.slides.forEach((track, index) =>
                    this.emitSlides(eachSlide, track.brk, parsed.button, simaiTrackArgs(track.segments), track.wait, head, parsed.headless || index > 0, parsed.firework && index === 0, group.beat),
                )
            }
        }
    }

    private emitNote(archetype: TapName, button: number, rotation: number | null, firework: boolean, beat: number) {
        this.ensureBpm()
        const entity = makeEntity(archetype, {
            button,
            firework,
            '#BEAT': beat,
            speed: 1,
            hasCustomRotation: rotation !== null,
            rotateSpeed: rotation || 0,
        })
        this.entities.push(entity)
        return entity
    }

    private emitHold(archetype: HoldName, button: number, seconds: number | null, firework: boolean, beat: number) {
        this.ensureBpm()
        if (seconds !== null && seconds < 0) throw new SimaiError("Hold time can't be negative")
        const entity = makeEntity(archetype, { button, firework, '#BEAT': beat, speed: 1, holdDuration: 0 })
        if (seconds !== null) this.pendingHolds.push({ entity, beat, seconds })
        this.entities.push(entity)
    }

    private emitTouchHold(archetype: TouchHoldName, sensor: string, seconds: number | null, firework: boolean, beat: number) {
        this.ensureBpm()
        if (seconds !== null && seconds < 0) throw new SimaiError("Hold time can't be negative")
        const entity = makeEntity(archetype, { sensor: SENSORS[sensor]!, firework, '#BEAT': beat, speed: 1, holdDuration: 0 })
        if (seconds !== null) this.pendingHolds.push({ entity, beat, seconds })
        this.entities.push(entity)
        this.touches.set(entity, { entity, sensor, isHold: true })
    }

    private emitTouch(archetype: TouchName, sensor: string, firework: boolean, beat: number) {
        this.ensureBpm()
        const entity = makeEntity(archetype, { sensor: SENSORS[sensor]!, firework, '#BEAT': beat, speed: 1 })
        this.entities.push(entity)
        this.touches.set(entity, { entity, sensor, isHold: false })
    }

    private emitSlides(
        each: boolean,
        brk: boolean,
        button: number,
        trackArgs: TrackArg[],
        waitSeconds: number,
        headArchetype: TapName,
        headless: boolean,
        headFirework: boolean,
        beat: number,
    ) {
        this.ensureBpm()
        if (trackArgs.length === 0) throw new SimaiError('A slide needs at least one track')
        const useSeconds = usesSeconds(trackArgs)
        const pending: PendingSlide = { beat, waitBeats: null, waitSeconds, segments: [] }
        this.pendingSlides.push(pending)

        const head = headless ? null : this.emitNote(headArchetype, button, null, headFirework, beat)

        const build = (args: TrackArg[], start: number, prev: SlideEntity | null, pathTime: number, wifiFireworkIn: boolean): SlideEntity => {
            const [arg, ...rest] = args as [TrackArg, ...TrackArg[]]
            const isWifi = arg.track === TRACKS.FAN
            const subL = arg.subTracks?.[0] ?? []
            const subR = arg.subTracks?.[1] ?? []
            const hasNext = rest.length > 0 || subL.length > 0 || subR.length > 0
            if (arg.firework && hasNext && !isWifi) throw new SimaiError('Only a final track or a Wi-Fi can have a firework')
            const wifiFirework = wifiFireworkIn || (isWifi && arg.firework)

            let slideTime: number
            if (useSeconds) {
                const seconds = arg.slideSeconds ?? (hasNext ? 0 : null)
                if (seconds === null) throw new SimaiError('A final slide needs slide_seconds or total_slide_seconds')
                slideTime = seconds
            } else {
                if (!hasNext) throw new SimaiError('A final slide needs slide_time or total_slide_time')
                slideTime = 0
            }
            const pathStart = pathTime
            const pathEnd = pathTime + slideTime
            if (!hasNext && pathEnd < 0) throw new SimaiError("Total slide time along a path can't be negative")

            const common = {
                '#BEAT': beat,
                track: arg.track,
                button: start,
                isMirrored: arg.mirrored,
                waitDuration: 1,
                slideDuration: useSeconds ? 0 : slideTime,
                speed: 1,
            }
            const link = (entity: SlideEntity) => {
                pending.segments.push([entity, useSeconds ? pathStart : null, slideTime])
                if (prev === null && head !== null) entity.fields.headNote = head
                if (prev !== null) entity.fields.prevSlide = prev
                this.entities.push(entity)
            }
            if (!hasNext) {
                const entity = makeEntity(slideArchetype(each, brk, isWifi), { ...common, firework: arg.firework || wifiFirework })
                link(entity)
                return entity
            }

            const entity = isWifi ? makeEntity('ConnWifiSlideNote', common) : makeEntity('ConnSlideNote', common)
            link(entity)
            if (rest.length > 0) entity.fields.nextSlide = build(rest, slideEndButton(arg.end, start, arg.mirrored), entity, pathEnd, wifiFirework)
            if (subL.length > 0 || subR.length > 0) {
                if (entity.archetype !== 'ConnWifiSlideNote') throw new SimaiError('Only a Wi-Fi slide can branch')
                if (subL.length > 0) entity.fields.nextSlideL = build(subL, slideEndButton(WIFI_LEFT_END, start, arg.mirrored), entity, pathEnd, wifiFirework)
                if (subR.length > 0) entity.fields.nextSlideR = build(subR, slideEndButton(WIFI_RIGHT_END, start, arg.mirrored), entity, pathEnd, wifiFirework)
            }
            return entity
        }

        build(trackArgs, button, null, 0, false)
    }

    private resolveSeconds() {
        const tempo = new TempoMap(this.entities.filter(isBpmChange).map((e) => [e.fields['#BEAT'], e.fields['#BPM']]))
        for (const hold of this.pendingHolds) {
            const end = tempo.timeToBeat(tempo.beatToTime(hold.beat) + hold.seconds)
            hold.entity.fields.holdDuration = end - hold.beat
        }
        for (const slide of this.pendingSlides) {
            const starStart =
                slide.waitSeconds !== null ? tempo.beatToTime(slide.beat) + slide.waitSeconds : tempo.beatToTime(slide.beat + slide.waitBeats!)
            const waitBeats = tempo.timeToBeat(starStart) - slide.beat
            for (const [entity, offset, seconds] of slide.segments) {
                entity.fields.waitDuration = waitBeats
                if (offset !== null) {
                    entity.fields.slideDuration = tempo.timeToBeat(starStart + offset + seconds) - tempo.timeToBeat(starStart + offset)
                }
            }
        }
    }

    getLevel(): AnyEntity[] {
        this.resolveSeconds()
        const buttons = new Map<number, EntityOf<TapName | HoldName>[]>()
        const touches = new Map<number, Touch[]>()
        for (const entity of this.entities) {
            if (isTouchNote(entity)) {
                const beat = entity.fields['#BEAT']
                touches.set(beat, [...(touches.get(beat) ?? []), this.touches.get(entity)!])
            } else if (isButtonNote(entity)) {
                const beat = entity.fields['#BEAT']
                buttons.set(beat, [...(buttons.get(beat) ?? []), entity])
            }
        }
        const eachLines: AnyEntity[] = []
        for (const notes of buttons.values()) {
            for (let i = 0; i + 1 < notes.length; i++) {
                const [left, right] = [notes[i]!, notes[i + 1]!]
                if (left.fields.button !== right.fields.button) eachLines.push(makeEntity('EachLine', { left, right }))
            }
        }
        for (const members of touches.values()) {
            for (const group of groupTouches(members)) {
                if (group.length > 2) {
                    for (const m of group) {
                        m.entity.fields.group = group[0]!.entity
                        m.entity.fields.groupSize = group.length
                    }
                }
                const holds = group.filter((m) => m.isHold)
                if (holds.length > 2) {
                    for (const m of holds) {
                        m.entity.fields.holdGroup = holds[0]!.entity
                        m.entity.fields.holdGroupSize = holds.length
                    }
                }
            }
        }
        const hasBpm = this.entities.some(isBpmChange)
        return [...(hasBpm ? [] : [makeEntity('#BPM_CHANGE', { '#BEAT': 0, '#BPM': DEFAULT_BPM })]), ...this.entities, ...eachLines]
    }
}

// Level data

export type LevelDataEntry = { name: string; value: number } | { name: string; ref: string }
export type LevelData = { bgmOffset: number; entities: { name: string; archetype: string; data: LevelDataEntry[] }[] }

const floatOrNull = (maidata: Record<string, string>, key: string) => {
    if (!(key in maidata)) return null
    try {
        return pyFloat(maidata[key]!)
    } catch {
        return null
    }
}

const wholeBpmOf = (maidata: Record<string, string>) => {
    if (!('wholebpm' in maidata)) return undefined
    const bpm = floatOrNull(maidata, 'wholebpm')
    if (bpm === null) throw new SimaiError('&wholebpm is not a number')
    return bpm
}

const serialize = (bgmOffset: number, entities: AnyEntity[]): LevelData => {
    if (!Number.isFinite(bgmOffset)) throw new SimaiError(`&first is ${bgmOffset}`)
    const names = new Map(entities.map((e, i) => [e, `${i}_${e.archetype}`]))
    return {
        bgmOffset,
        entities: entities.map((entity) => ({
            name: names.get(entity)!,
            archetype: entity.archetype,
            data: Object.entries(entity.fields as Record<string, number | boolean | AnyEntity | null>).map(([name, value]): LevelDataEntry => {
                if (value instanceof Entity) return { name, ref: names.get(value)! }
                if (value === null || value === false) return { name, value: 0 }
                if (value === true) return { name, value: 1 }
                if (!Number.isFinite(value)) throw new SimaiError(`field '${name}': ${value} is not a finite number`)
                return { name, value }
            }),
        })),
    }
}

/**
 * The level data the Minimai engine tool builds for ``&inote_<chart>`` (test_level.py build_song_levels).
 * `bpm`, the song's (zetaraku's), sets the count-in; `&wholebpm` only without it.
 */
export const buildLevelData = (text: string, chart: number, bpm?: number, warnings?: string[]): LevelData => {
    const maidata = readMaidata(text)
    const countInBpm = bpm ?? wholeBpmOf(maidata)
    const builder = new LevelBuilder()
    builder.parseMaidata(text, chart, warnings)
    const entities = [makeEntity('Initialization', { countInBpm: countInBpm ?? 0 }), ...builder.getLevel()]
    const first = floatOrNull(maidata, `first_${chart}`) ?? (floatOrNull(maidata, 'first') || 0)
    return serialize(first, entities)
}
