// Reads what scoring needs from a Minimai replay: each scored note's own judgment (the engine exports
// `arcadeJudgment` per entity), the score stream's final value and highest combo, and the options that bear on
// ranking. Sonolus's own result (`result`) is not used: its combo and four judgments do not map onto the engine's.
import type { ReplayConfiguration, ReplayData } from '@sonolus/core'

import { REPLAY_LAYOUT } from 'sonolus-minimai-engine'

/** The engine's ScoreSnapshot at the end of the play. */
export type FinalScore = Record<keyof typeof REPLAY_LAYOUT.scoreStreams, number>

/** The engine options that bear on ranking. */
export type PlayOptions = { levelSpeed: number; strictSlideJudgment: boolean; lifeChallenge: number; endAtZeroLife: boolean }

export type ReadReplay = {
    version?: number
    entityCount: number
    /** By entity index, the engine's ArcadeJudgment value; 0, or undefined (nothing exported), is a note never judged. */
    judgments: (number | undefined)[]
    final: FinalScore
    maxCombo: number
    /** An earned or lost amount went down between entries: not something the engine writes. */
    decreasing?: string
    options: PlayOptions
}

/** The exported field each scored note writes (minimai/play/*.py `exported(name="arcadeJudgment")`). */
const JUDGMENT_FIELD = 'arcadeJudgment'
/** The names Sonolus stores beside the option values (minimai/lib/options.py; `#SPEED` is the level speed). */
const OPTION_NAMES = {
    levelSpeed: '#SPEED',
    strictSlideJudgment: 'Strict Slide Judgment',
    lifeChallenge: 'Life Challenge',
    endAtZeroLife: 'End at 0 Life',
}

export class ReplayError extends Error {}

/** A stream's keys and values are each stored as the difference from the entry before. */
const decode = (stream: { values: number[] } | undefined) => {
    let total = 0
    return (stream?.values ?? []).map((delta) => (total += delta))
}

const optionsOf = (configuration: ReplayConfiguration): PlayOptions => {
    const names = (configuration.optionNames ?? []).map((n) => (typeof n === 'string' ? n : String(n)))
    const value = (name: string) => {
        const i = names.indexOf(name)
        if (i < 0 || typeof configuration.options[i] !== 'number') throw new ReplayError(`the configuration has no option '${name}'`)
        return configuration.options[i]
    }
    return {
        levelSpeed: value(OPTION_NAMES.levelSpeed),
        strictSlideJudgment: value(OPTION_NAMES.strictSlideJudgment) !== 0,
        lifeChallenge: value(OPTION_NAMES.lifeChallenge),
        endAtZeroLife: value(OPTION_NAMES.endAtZeroLife) !== 0,
    }
}

export const readReplay = (data: ReplayData, configuration: ReplayConfiguration): ReadReplay => {
    if (!Array.isArray(data.entities)) throw new ReplayError('the replay has no entities')
    const field = (entity: ReplayData['entities'][number] | undefined, name: string) => entity?.data?.find((d) => d.name === name)?.value
    const streams = new Map((data.streams ?? []).map((s) => [s.id, s]))
    const final = {} as FinalScore
    let decreasing: string | undefined
    let maxCombo = 0
    for (const [name, id] of Object.entries(REPLAY_LAYOUT.scoreStreams) as [keyof FinalScore, number][]) {
        const values = decode(streams.get(id))
        final[name] = values.at(-1) ?? 0
        if (name === 'combo') maxCombo = Math.max(0, ...values)
        else if (name !== 'grade' && name !== 'life' && !decreasing && values.some((v, i) => i > 0 && v < values[i - 1]!)) decreasing = name
    }
    return {
        version: field(data.entities[0], 'replayVersion'),
        entityCount: data.entities.length,
        judgments: data.entities.map((e) => field(e, JUDGMENT_FIELD)),
        final,
        maxCombo,
        decreasing,
        options: optionsOf(configuration),
    }
}
