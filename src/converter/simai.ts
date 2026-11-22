// Port of minimai/simai.py. Arithmetic keeps Python's order of operations so beats match bit for bit.

export const DEFAULT_BPM = 120
export const DEFAULT_DIVISION = 4
const PSEUDO_EACH_SECONDS = 0.001

const SLIDE_SHAPES = ['pp', 'qq', '-', '^', '<', '>', 'v', 'p', 'q', 's', 'z', 'V', 'w'] as const

export const EXT_WIFI_MULTI_CHAIN = 'wifi_multi_chain'
export const EXT_NOTE_FIREWORKS = 'note_fireworks'
const ALL_EXTENSIONS = new Set([EXT_WIFI_MULTI_CHAIN, EXT_NOTE_FIREWORKS])
const WIFI_BRANCH_CHAR = '~'

export class SimaiError extends Error {}

/** Python's ``(button - 1 + offset) % 8 + 1``, with its floored modulo. */
export const buttonShift = (button: number, offset: number) => ((((button - 1 + offset) % 8) + 8) % 8) + 1

const getWifiEnds = (start: number): [number, number] => [buttonShift(start, 5), buttonShift(start, 3)]

/** Python's ``float()`` on a string: surrounding whitespace, underscores between digits, inf and nan. */
export const pyFloat = (text: string): number => {
    const t = text.trim()
    if (/^[+-]?(\d(_?\d)*(\.(\d(_?\d)*)?)?|\.\d(_?\d)*)([eE][+-]?\d(_?\d)*)?$/.test(t)) return Number(t.replace(/_/g, ''))
    const special = /^([+-]?)(inf|infinity|nan)$/i.exec(t)
    if (special) return special[2]!.toLowerCase() === 'nan' ? Number.NaN : (special[1] === '-' ? -1 : 1) * Number.POSITIVE_INFINITY
    throw new SimaiError(`could not convert string to float: '${text}'`)
}

const digitAt = (text: string, pos: number) => {
    const char = text[pos]
    if (char === undefined || !/^[0-9]$/.test(char)) throw new SimaiError(`Invalid slide '${text}'`)
    return Number(char)
}

export class SimaiState {
    constructor(
        public beat = 0,
        public bpm: number | null = null,
        public division = DEFAULT_DIVISION,
        public commaSeconds: number | null = null,
        public lastAdvance = 0,
    ) {}

    /** Text read with a part ignored (minimai's `SimaiWarning`s), in the order met. */
    warnings: string[] = []

    get currentBpm() {
        return this.bpm ?? DEFAULT_BPM
    }

    get commaBeats() {
        return this.commaSeconds !== null ? this.secondsToBeats(this.commaSeconds) : 4 / this.division
    }

    secondsToBeats(seconds: number) {
        return (seconds * this.currentBpm) / 60
    }

    beatsToSeconds(beats: number, bpm: number | null = null) {
        return (beats * 60) / (bpm === null ? this.currentBpm : bpm)
    }

    advance() {
        this.lastAdvance = this.commaBeats
        this.beat += this.lastAdvance
    }
}

export type SimaiLength = { seconds: number; wait: number | null }

export type SimaiSegment = {
    shape: string
    start: number
    end: number
    turn: number | null
    length: SimaiLength | null
    firework: boolean
    branches: [SimaiSegment[] | null, SimaiSegment[] | null]
}

export type SimaiSlide = { segments: SimaiSegment[]; wait: number; brk: boolean }

export type SimaiTap = { kind: 'tap'; button: number; brk: boolean; ex: boolean; star: boolean; starRotate: boolean; firework: boolean }
export type SimaiHold = { kind: 'hold'; button: number; brk: boolean; ex: boolean; firework: boolean; length: SimaiLength | null }
export type SimaiTouch = {
    kind: 'touch'
    sensor: string
    brk: boolean
    ex: boolean
    firework: boolean
    hold: boolean
    length: SimaiLength | null
}
export type SimaiSlideNote = {
    kind: 'slide'
    button: number
    brk: boolean
    ex: boolean
    firework: boolean
    tapHead: boolean
    headless: boolean
    slides: SimaiSlide[]
}
export type SimaiNote = SimaiTap | SimaiHold | SimaiTouch | SimaiSlideNote

export type SimaiGroup = { type: 'group'; beat: number; notes: SimaiNote[] }
export type SimaiBpmChange = { type: 'bpm'; beat: number; bpm: number }
export type SimaiChart = { events: (SimaiGroup | SimaiBpmChange)[]; state: SimaiState; maidata: Record<string, string> }

// maidata

/** Python's ``str.splitlines()``. */
const splitLines = (text: string) => {
    // Python's str.splitlines boundaries, control characters included.
    // oxlint-disable-next-line no-control-regex
    const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/)
    if (lines.at(-1) === '') lines.pop()
    return lines
}

// oxlint-disable-next-line no-control-regex -- Python's str.strip whitespace includes \x1c-\x1f
const pyStrip = (text: string) => text.replace(/^[\s\x1c-\x1f\x85]+|[\s\x1c-\x1f\x85]+$/g, '')

export const readMaidata = (text: string): Record<string, string> => {
    const entries: Record<string, string> = {}
    let key: string | null = null
    for (const raw of splitLines(text.replace(/^﻿/, ''))) {
        const line = pyStrip(raw)
        if (line.startsWith('&')) {
            const rest = line.slice(1)
            const eq = rest.indexOf('=')
            key = eq === -1 ? rest : rest.slice(0, eq)
            entries[key] = eq === -1 ? '' : rest.slice(eq + 1)
        } else if (key !== null) {
            entries[key] += `\n${line}`
        }
    }
    return entries
}

export const getExtensions = (maidata: Record<string, string>) => {
    const names = new Set((maidata.feat_ext ?? '').split(',').map(pyStrip).filter(Boolean))
    const unknown = [...names].filter((n) => !ALL_EXTENSIONS.has(n)).sort()
    if (unknown.length > 0) throw new SimaiError(`Unknown Minimai extensions: ${unknown.join(', ')}`)
    return names
}

export const parseMaidata = (text: string, chart: number | string, state?: SimaiState): SimaiChart => {
    const maidata = readMaidata(text)
    const key = `inote_${chart}`
    if (!(key in maidata)) throw new SimaiError(`maidata has no ${key}`)
    const result = parseSimai(maidata[key]!, state, getExtensions(maidata))
    result.maidata = maidata
    return result
}

// Slots and groups

export const parseSimai = (source: string, state?: SimaiState, extensions: Set<string> = ALL_EXTENSIONS): SimaiChart => {
    const chart: SimaiChart = { events: [], state: state ?? new SimaiState(), maidata: {} }
    let text = source.replace(/\|\|[^\n]*/g, '').replace(/\s+/g, '')
    const end = /E(?![1-8])/.exec(text)
    if (end) text = text.slice(0, end.index)
    const slots = text.split(',')
    slots.forEach((slot, index) => parseSlot(chart, slot, index < slots.length - 1, extensions))
    return chart
}

const parseSlot = (chart: SimaiChart, source: string, closed: boolean, extensions: Set<string>) => {
    const state = chart.state
    let slot = source
    for (;;) {
        const match = /^\((\d+(?:\.\d+)?)\)|^\{(#)?(\d+(?:\.\d+)?)\}/.exec(slot)
        if (!match) break
        if (match[1] !== undefined) {
            state.bpm = pyFloat(match[1])
            chart.events.push({ type: 'bpm', beat: state.beat, bpm: state.bpm })
        } else if (match[2]) {
            state.commaSeconds = pyFloat(match[3]!)
        } else {
            state.division = pyFloat(match[3]!)
            state.commaSeconds = null
        }
        slot = slot.slice(match[0].length)
    }
    if (slot) {
        const pseudoOffset = state.secondsToBeats(PSEUDO_EACH_SECONDS)
        slot.split('`').forEach((group, order) => chart.events.push(parseGroup(group, state.beat + order * pseudoOffset, state, extensions)))
    }
    if (closed) state.advance()
}

const TOUCH_TOKEN = String.raw`(?:[ABDE][1-8]|C\d?)[bfhx]*(?:\[[^\]]*\])?[bfhx]*`

const parseGroup = (group: string, beat: number, state: SimaiState, extensions: Set<string>): SimaiGroup => {
    let tokens = group.split('/').filter(Boolean)
    // Digits only, so splitting by code point is exact.
    // oxlint-disable-next-line typescript/no-misused-spread
    if (tokens.length === 1 && /^[1-8]{2,}$/.test(tokens[0]!)) tokens = [...tokens[0]!]
    tokens = tokens.flatMap((token) =>
        new RegExp(`^(?:${TOUCH_TOKEN}){2,}$`).test(token) ? (token.match(new RegExp(TOUCH_TOKEN, 'g')) ?? []) : [token],
    )
    return { type: 'group', beat, notes: tokens.map((token) => parseNote(token, state, extensions)) }
}

// Notes

const split1 = (text: string, separator: string): [string, string] => {
    const at = text.indexOf(separator)
    return [text.slice(0, at), text.slice(at + separator.length)]
}

export const parseLength = (source: string, state: SimaiState): SimaiLength => {
    let text = source
    let wait: number | null = null
    if (text.includes('##')) {
        const [waitText, rest] = split1(text, '##')
        wait = pyFloat(waitText)
        text = rest
    }
    let bpm: number | null = null
    if (text.includes('#')) {
        const [bpmText, rest] = split1(text, '#')
        text = rest
        if (!bpmText) return { seconds: pyFloat(text), wait }
        bpm = pyFloat(bpmText)
        if (wait === null) wait = state.beatsToSeconds(1, bpm)
    }
    if (text.includes(':')) {
        const parts = text.split(':')
        if (parts.length !== 2) throw new SimaiError(`too many values to unpack (expected 2)`)
        const beats = (4 / pyFloat(parts[0]!)) * pyFloat(parts[1]!)
        return { seconds: state.beatsToSeconds(beats, bpm), wait }
    }
    if (bpm !== null || wait !== null) return { seconds: pyFloat(text), wait }
    throw new SimaiError(`Invalid length [${text}]`)
}

const checkFirework = (flags: string, text: string, extensions: Set<string>) => {
    if (flags.includes('f') && !extensions.has(EXT_NOTE_FIREWORKS)) {
        throw new SimaiError(`'f' needs the ${EXT_NOTE_FIREWORKS} extension: '${text}'`)
    }
}

export const parseNote = (token: string, state: SimaiState, extensions: Set<string> = ALL_EXTENSIONS): SimaiNote => {
    if ('ABCDE'.includes(token[0]!)) {
        const m = /^([ABDE][1-8]|C\d?)([bfhx]*)(?:\[([^\]]*)\])?([bfhx]*)$/.exec(token)
        if (!m) throw new SimaiError(`Invalid touch '${token}'`)
        const flags = m[2]! + m[4]!
        const length = m[3] !== undefined ? parseLength(m[3], state) : null
        let sensor = m[1]!
        if (sensor.startsWith('C')) {
            if (!['C', 'C1', 'C2'].includes(sensor)) state.warnings.push(`The number after 'C' is ignored: '${token}'`)
            sensor = 'C'
        }
        return {
            kind: 'touch',
            sensor,
            brk: flags.includes('b'),
            ex: flags.includes('x'),
            firework: flags.includes('f'),
            hold: flags.includes('h'),
            length,
        }
    }

    const m = /^([1-8])([bfx@?!$]*)/.exec(token)
    if (!m) throw new SimaiError(`Invalid note '${token}'`)
    const button = Number(m[1])
    let flags = m[2]!
    const rest = token.slice(m[0].length)

    if (rest.startsWith('h')) {
        const hold = /^h([bfx]*)(?:\[([^\]]*)\])?([bfx]*)$/.exec(rest)
        if (!hold) throw new SimaiError(`Invalid hold '${token}'`)
        flags += hold[1]! + hold[3]!
        checkFirework(flags, token, extensions)
        return {
            kind: 'hold',
            button,
            brk: flags.includes('b'),
            ex: flags.includes('x'),
            firework: flags.includes('f'),
            length: hold[2] !== undefined ? parseLength(hold[2], state) : null,
        }
    }
    if (!rest || /^[bfx$]*$/.test(rest)) {
        flags += rest
        checkFirework(flags, token, extensions)
        const dollars = flags.split('$').length - 1
        return {
            kind: 'tap',
            button,
            brk: flags.includes('b'),
            ex: flags.includes('x'),
            star: dollars > 0,
            starRotate: dollars > 1,
            firework: flags.includes('f'),
        }
    }

    checkFirework(flags, token, extensions)
    const headless = flags.includes('?') || flags.includes('!')
    if (headless && flags.includes('f')) throw new SimaiError(`A headless slide has no head for a firework: '${token}'`)
    // Head options before a later track's shape do nothing: dropped, with a warning once the tracks are read.
    const trackTexts = rest.split('*')
    const ignored: string[] = []
    for (let index = 1; index < trackTexts.length; index++) {
        const markers = /^[bfx$@?!]*/.exec(trackTexts[index]!)![0]
        ignored.push(markers)
        trackTexts[index] = trackTexts[index]!.slice(markers.length)
    }
    const slides = trackTexts.map((track) => parseSlide(button, track, state, extensions))
    for (const markers of ignored) if (markers) state.warnings.push(`'${markers}' before a '*' track's shape does nothing: '${token}'`)
    // `x` after a segment's end also goes on the head.
    const exCount = flags.split('x').length - 1 + trackTexts.reduce((n, text) => n + text.split('x').length - 1, 0)
    if (exCount > 1) state.warnings.push(`'x' given more than once: '${token}'`)
    return {
        kind: 'slide',
        button,
        brk: flags.includes('b'),
        ex: exCount > 0,
        firework: flags.includes('f'),
        tapHead: flags.includes('@'),
        headless,
        slides,
    }
}

// Slides

const parseSegments = (startButton: number, text: string, state: SimaiState, extensions: Set<string>): [SimaiSegment[], boolean] => {
    const segments: SimaiSegment[] = []
    let brk = false
    let pos = 0
    let start = startButton
    while (pos < text.length) {
        const shape = SLIDE_SHAPES.find((s) => text.startsWith(s, pos))
        if (shape === undefined) throw new SimaiError(`Invalid slide '${text}'`)
        pos += shape.length
        let turn: number | null = null
        if (shape === 'V') turn = digitAt(text, pos++)
        const end = digitAt(text, pos++)
        const segment: SimaiSegment = { shape, start, end, turn, length: null, firework: false, branches: [null, null] }
        // `x` is the head's, read by parseNote.
        while (pos < text.length && 'bfx['.includes(text[pos]!)) {
            if (text[pos] === 'b') {
                brk = true
                pos += 1
            } else if (text[pos] === 'x') {
                pos += 1
            } else if (text[pos] === 'f') {
                checkFirework('f', text, extensions)
                segment.firework = true
                pos += 1
            } else {
                const close = text.indexOf(']', pos)
                if (close === -1) throw new SimaiError('substring not found')
                segment.length = parseLength(text.slice(pos + 1, close), state)
                pos = close + 1
            }
        }
        segments.push(segment)
        start = end
    }
    for (const segment of segments.slice(0, -1)) {
        if (segment.firework && segment.shape !== 'w') throw new SimaiError(`'f' goes after a chain's last segment or a Wi-Fi: '${text}'`)
    }
    return [segments, brk]
}

class WifiSlots {
    used: [boolean, boolean] = [false, false]

    constructor(
        readonly segment: SimaiSegment,
        readonly remainingSeconds: number,
    ) {}

    get isFull() {
        return this.used[0] && this.used[1]
    }

    take(source: string, state: SimaiState, extensions: Set<string>): [SimaiSegment[], boolean] | null {
        const ends = getWifiEnds(this.segment.start)
        let slot = source
        let side: number
        if (slot && /^[0-9]/.test(slot)) {
            side = ends.indexOf(Number(slot[0]))
            if (side === -1) throw new SimaiError(`${slot[0]} is not in list`)
            slot = slot.slice(1)
        } else {
            side = this.used.indexOf(false)
        }
        if (this.used[side]) throw new SimaiError(`Wi-Fi branch ${'LR'[side]} given twice`)
        this.used[side] = true
        if (!slot) return null
        const [branch, brk] = parseSegments(ends[side]!, slot, state, extensions)
        if (branch.every((s) => s.length === null)) branch.at(-1)!.length = { seconds: this.remainingSeconds, wait: null }
        this.segment.branches[side] = branch
        return [branch, brk]
    }
}

const pushWifiSlots = (stack: WifiSlots[], segments: SimaiSegment[]) => {
    segments.forEach((segment, index) => {
        if (segment.shape !== 'w') return
        let remaining = 0
        for (const s of segments.slice(index + 1)) if (s.length !== null) remaining += s.length.seconds
        stack.push(new WifiSlots(segment, remaining))
    })
}

const parseSlide = (button: number, text: string, state: SimaiState, extensions: Set<string>): SimaiSlide => {
    const [mainText, ...slots] = text.split(WIFI_BRANCH_CHAR)
    if (slots.length > 0 && !extensions.has(EXT_WIFI_MULTI_CHAIN)) {
        throw new SimaiError(`'${WIFI_BRANCH_CHAR}' needs the ${EXT_WIFI_MULTI_CHAIN} extension: '${text}'`)
    }
    const [main, mainBrk] = parseSegments(button, mainText!, state, extensions)
    let brk = mainBrk
    if (main.length === 0) throw new SimaiError(`Empty slide '${text}'`)

    // Slots go to the most recently written Wi-Fi with a free side (a stack); Wi-Fi inside a
    // branch are pushed when that branch is read. A side button pops Wi-Fi without that end.
    const stack: WifiSlots[] = []
    pushWifiSlots(stack, main)
    for (const slot of slots) {
        while (stack.length > 0 && stack.at(-1)!.isFull) stack.pop()
        if (slot && /^[0-9]/.test(slot)) {
            while (stack.length > 0 && !getWifiEnds(stack.at(-1)!.segment.start).includes(Number(slot[0]))) stack.pop()
        }
        if (stack.length === 0) throw new SimaiError(`No Wi-Fi left for branch '${WIFI_BRANCH_CHAR}${slot}' in '${text}'`)
        const taken = stack.at(-1)!.take(slot, state, extensions)
        if (taken !== null) {
            brk = brk || taken[1]
            pushWifiSlots(stack, taken[0])
        }
    }

    const wait = main.find((s) => s.length !== null && s.length.wait !== null)?.length?.wait
    return { segments: main, wait: wait ?? state.beatsToSeconds(1), brk }
}
