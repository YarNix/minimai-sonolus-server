// Checks a replay against the level data it was played on, and finishes the score into achievement and DX score
// as the engine shows them. Pure: the caller reads the replay (readReplay) and the board's level data.
//
// The score is recounted from each scored note's exported judgment with the engine's own tables
// (scoring.generated.ts), and the replay's score stream must end on the same numbers. This stops casual
// tampering only: a replay forged consistently, judgments and stream alike, passes.
import {
    countBreakSlides,
    GRADES,
    isArchetype,
    kindOf,
    REPLAY_LAYOUT,
    SCORE_CONSTANTS,
    SCORE_JUDGMENTS,
    scoreRule,
} from 'sonolus-minimai-engine'
import type { NoteCounts } from '../catalog/schema.js'
import type { FinalScore, ReadReplay } from './replay.js'

export type JudgmentName = (typeof SCORE_JUDGMENTS)[keyof typeof SCORE_JUDGMENTS]['name']
export type Grade = (typeof GRADES)[number]
/** Notes by judgment; `unscored` are the notes a Life Challenge dropped (counted as missed). */
export type JudgmentCounts = Record<JudgmentName | 'unscored', number>
/** A note's row in the result screen's table: its kind, or break for any break note. */
export type NoteKind = keyof NoteCounts
export const NOTE_KINDS: readonly NoteKind[] = ['tap', 'hold', 'slide', 'touch', 'break']

export type Rejection =
    | 'replay-version'
    | 'entity-count'
    | 'level-speed'
    | 'strict-slide-with-break-slides'
    | 'not-a-number'
    | 'bad-judgment'
    | 'unscored-note'
    | 'stream-decreasing'
    | 'stream-mismatch'
    | 'combo-above-notes'

export type Validation =
    | {
          ok: true
          /** Floored to 4 decimals as the engine shows it, in units of 0.0001% (101.0000% is 1010000). */
          achievementUnits: number
          achievement: number
          dxScore: number
          maxCombo: number
          grade: Grade
          /** Scored notes by the engine's judgment. */
          judgments: JudgmentCounts
          /** The same, for each kind of note. */
          byKind: Record<NoteKind, JudgmentCounts>
          /** A Life Challenge ended the play: the notes after it count as missed. */
          endedByChallenge: boolean
      }
    | { ok: false; reason: Rejection; detail: string }

export const ACHIEVEMENT_STEPS = 10_000
/** The engine's allowance before flooring (counter.py `ACHIEVEMENT_EPSILON`). */
const ACHIEVEMENT_EPSILON = 1e-3
/** The stream stores floats; every real amount is a whole number. */
const TOLERANCE = 0.5

const reject = (reason: Rejection, detail: string): Validation => ({ ok: false, reason, detail })

/** Achievement in units of 0.0001%, floored as the engine's counter does; a total below 1 counts as 1. */
export const achievementUnits = (baseEarned: number, totalBase: number, bonusEarned: number, totalBonus: number) =>
    Math.floor(
        ((baseEarned / Math.max(totalBase, 1)) * 100 + bonusEarned / Math.max(totalBonus, 1)) * ACHIEVEMENT_STEPS + ACHIEVEMENT_EPSILON,
    )

export const validatePlay = (entities: readonly { archetype: string }[], replay: ReadReplay): Validation => {
    if (replay.version !== REPLAY_LAYOUT.version)
        return reject('replay-version', `replay version ${replay.version}, this server reads ${REPLAY_LAYOUT.version}`)
    if (replay.entityCount !== entities.length)
        return reject('entity-count', `${replay.entityCount} entities for a level of ${entities.length}`)
    const { options, final } = replay
    // Only plays at 100% level speed are ranked.
    if (Math.abs(options.levelSpeed - 1) > 1e-6)
        return reject('level-speed', `level speed ${Math.round(options.levelSpeed * 100)}%, only 100% is ranked`)
    const breakSlides = countBreakSlides(entities)
    if (options.strictSlideJudgment && breakSlides > 0)
        return reject('strict-slide-with-break-slides', `Strict Slide Judgment on a chart with ${breakSlides} break slides`)
    const bad = Object.entries(final).find(([, v]) => !Number.isFinite(v))
    if (bad) return reject('not-a-number', `${bad[0]} is ${bad[1]}`)
    if (replay.decreasing) return reject('stream-decreasing', `${replay.decreasing} went down during the play`)

    // With End at 0 Life, the notes after the last life leave unscored (NONE), which counts as missed.
    const endedByChallenge = options.lifeChallenge > 0 && options.endAtZeroLife && final.life <= 0
    const { normalBase, breakBase, breakBonus, dx } = SCORE_CONSTANTS
    const sum: Omit<FinalScore, 'combo' | 'grade' | 'life'> = {
        baseEarned: 0,
        baseLost: 0,
        bonusEarned: 0,
        bonusLost: 0,
        dxEarned: 0,
        dxLost: 0,
    }
    const totals = { base: 0, bonus: 0 }
    const noJudgments = () =>
        Object.fromEntries([...Object.values(SCORE_JUDGMENTS).map((j) => [j.name, 0]), ['unscored', 0]]) as JudgmentCounts
    const judgments = noJudgments()
    const byKind = Object.fromEntries(NOTE_KINDS.map((kind) => [kind, noJudgments()])) as Record<NoteKind, JudgmentCounts>
    let grade = 0
    for (const [i, { archetype }] of entities.entries()) {
        if (!isArchetype(archetype)) continue
        const rule = scoreRule(archetype)
        if (!rule.scored) continue
        const kind: NoteKind = rule.break ? 'break' : (kindOf(archetype) ?? 'tap')
        const fullBase = rule.break ? breakBase : normalBase * rule.weight
        totals.base += fullBase
        if (rule.break) totals.bonus += breakBonus
        // A note the play never reached exports nothing (seen in real replays of a Life Challenge that ran out, and
        // of a play quit halfway); NONE (0) means the same.
        const value = replay.judgments[i] ?? 0
        if (value === 0) {
            if (!endedByChallenge) return reject('unscored-note', `entity ${i} (${archetype}) was never judged`)
            judgments.unscored++
            byKind[kind].unscored++
            continue
        }
        const j = SCORE_JUDGMENTS[String(value) as keyof typeof SCORE_JUDGMENTS] as
            | (typeof SCORE_JUDGMENTS)[keyof typeof SCORE_JUDGMENTS]
            | undefined
        if (!j) return reject('bad-judgment', `entity ${i} (${archetype}) has judgment ${value}`)
        judgments[j.name]++
        byKind[kind][j.name]++
        const base = rule.break ? j.breakBase : normalBase * j.baseRate * rule.weight
        sum.baseEarned += base
        sum.baseLost += fullBase - base
        if (rule.break) {
            sum.bonusEarned += j.breakBonus
            sum.bonusLost += breakBonus - j.breakBonus
        }
        sum.dxEarned += j.dx
        sum.dxLost += dx - j.dx
        grade = Math.max(grade, GRADES.indexOf(rule.break ? j.breakGrade : j.grade))
    }

    for (const [name, value] of Object.entries(sum) as [keyof typeof sum, number][])
        if (Math.abs(final[name] - value) > TOLERANCE)
            return reject('stream-mismatch', `the score stream ends on ${name} ${final[name]}, the notes' judgments give ${value}`)
    // The engine grades only the notes it judged; dropped notes then make the play's grade NONE.
    if (final.grade !== grade)
        return reject(
            'stream-mismatch',
            `the score stream ends on grade ${GRADES[final.grade] ?? final.grade}, the judgments give ${GRADES[grade]}`,
        )
    if (judgments.unscored > 0) grade = GRADES.length - 1
    const hits = Object.entries(judgments)
        .filter(([name]) => name !== 'MISS' && name !== 'unscored')
        .reduce((n, [, count]) => n + count, 0)
    if (replay.maxCombo > hits || final.combo > replay.maxCombo)
        return reject('combo-above-notes', `max combo ${replay.maxCombo} (final ${final.combo}) with ${hits} notes hit`)

    const units = achievementUnits(sum.baseEarned, totals.base, sum.bonusEarned, totals.bonus)
    return {
        ok: true,
        achievementUnits: units,
        achievement: units / ACHIEVEMENT_STEPS,
        dxScore: Math.round(sum.dxEarned),
        maxCombo: replay.maxCombo,
        grade: GRADES[grade]!,
        judgments,
        byKind,
        endedByChallenge,
    }
}
