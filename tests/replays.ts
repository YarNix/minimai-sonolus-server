// Replays as the Minimai engine writes them, for tests.
import type { ReplayConfiguration, ReplayData } from '@sonolus/core'

import { isArchetype } from '../src/converter/archetypes.js'
import { scoreRule } from '../src/converter/notes.js'
import { GRADES, REPLAY_LAYOUT, SCORE_CONSTANTS, SCORE_JUDGMENTS } from '../src/converter/scoring.generated.js'

/** The engine's judgment values by name (CRITICAL_PERFECT is 1 ... MISS is 8). */
export const J = Object.fromEntries(Object.entries(SCORE_JUDGMENTS).map(([value, j]) => [j.name, Number(value)])) as Record<string, number>

/** The indexes of a level's scored entities, in order. */
export const scoredIndexes = (entities: readonly { archetype: string }[]) =>
    entities.flatMap((e, i) => (isArchetype(e.archetype) && scoreRule(e.archetype).scored ? [i] : []))

export const replayOptions = (o: Partial<{ speed: number; strict: number; life: number; end: number }> = {}): ReplayConfiguration => ({
    options: [o.speed ?? 1, o.strict ?? 0, o.life ?? 0, o.end ?? 1],
    optionNames: ['#SPEED', 'Strict Slide Judgment', 'Life Challenge', 'End at 0 Life'],
})

/**
 * A replay as the engine writes it: each scored note exports its judgment (`judge(n)` for the n-th scored note;
 * 0 leaves it unscored), and report_score's running totals go into the score stream, one entry per note, as
 * differences from the entry before.
 */
export const engineReplay = (levelEntities: readonly { archetype: string }[], judge: (n: number) => number, life = 0): ReplayData => {
    const entities = levelEntities.map((): { data: { name: string; value: number }[] } => ({ data: [] }))
    entities[0]!.data.push({ name: 'replayVersion', value: REPLAY_LAYOUT.version })
    const running = { baseEarned: 0, baseLost: 0, bonusEarned: 0, bonusLost: 0, dxEarned: 0, dxLost: 0, combo: 0, grade: 0, life }
    const entries: (typeof running)[] = [{ ...running }]
    scoredIndexes(levelEntities).forEach((index, n) => {
        const value = judge(n)
        entities[index]!.data.push({ name: 'arcadeJudgment', value })
        if (value === 0) return
        const j = SCORE_JUDGMENTS[String(value) as keyof typeof SCORE_JUDGMENTS]
        const rule = scoreRule(levelEntities[index]!.archetype as never) as { weight: number; break: boolean }
        const full = rule.break ? SCORE_CONSTANTS.breakBase : SCORE_CONSTANTS.normalBase * rule.weight
        const base = rule.break ? j.breakBase : SCORE_CONSTANTS.normalBase * j.baseRate * rule.weight
        running.baseEarned += base
        running.baseLost += full - base
        if (rule.break) {
            running.bonusEarned += j.breakBonus
            running.bonusLost += SCORE_CONSTANTS.breakBonus - j.breakBonus
        }
        running.dxEarned += j.dx
        running.dxLost += SCORE_CONSTANTS.dx - j.dx
        running.combo = j.name === 'MISS' ? 0 : running.combo + 1
        running.grade = Math.max(running.grade, GRADES.indexOf(rule.break ? j.breakGrade : j.grade))
        entries.push({ ...running })
    })
    const streams = Object.entries(REPLAY_LAYOUT.scoreStreams).map(([name, id]) => {
        const values = entries.map((e) => e[name as keyof typeof running])
        return { id, keys: entries.map((_, i) => (i ? 0.1 : -100)), values: values.map((v, i) => (i ? v - values[i - 1]! : v)) }
    })
    return { entities, streams } as unknown as ReplayData
}
