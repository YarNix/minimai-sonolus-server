// A git-style line diff, for showing what an edit changed in a post's body.

type Op = { op: ' ' | '-' | '+'; text: string }

/** The edit from `a` to `b`, line by line, by their longest common subsequence: removals before additions. */
const opsOf = (a: string[], b: string[]): Op[] => {
    // common[i][j]: the length of the longest common subsequence of a[i..] and b[j..].
    const common = Array.from({ length: a.length + 1 }, () => Array.from<number>({ length: b.length + 1 }).fill(0))
    for (let i = a.length - 1; i >= 0; i--)
        for (let j = b.length - 1; j >= 0; j--)
            common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
    const ops: Op[] = []
    let [i, j] = [0, 0]
    while (i < a.length || j < b.length) {
        if (i < a.length && j < b.length && a[i] === b[j]) {
            ops.push({ op: ' ', text: a[i++]! })
            j++
        } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!)) ops.push({ op: '-', text: a[i++]! })
        else ops.push({ op: '+', text: b[j++]! })
    }
    return ops
}

/**
 * The lines that changed from `before` to `after`: `- old`, `+ new`, with `context` unchanged lines (`  same`) around
 * each change and `…` between changes further apart. At most `max` lines, then `… N more changed lines`. Empty when
 * nothing changed.
 */
export const lineDiff = (before: string, after: string, o: { context?: number; max?: number } = {}): string[] => {
    const { context = 2, max = 40 } = o
    const ops = opsOf(before.split('\n'), after.split('\n'))
    const changed = ops.flatMap((op, index) => (op.op === ' ' ? [] : [index]))
    if (changed.length === 0) return []
    const shown = new Set<number>()
    for (const index of changed)
        for (let k = Math.max(0, index - context); k <= Math.min(ops.length - 1, index + context); k++) shown.add(k)
    const out: string[] = []
    let last = -1
    let changedShown = 0
    for (const index of [...shown].sort((x, y) => x - y)) {
        if (out.length >= max) break
        if (last >= 0 && index > last + 1) {
            out.push('…')
            if (out.length >= max) break
        }
        const op = ops[index]!
        out.push(`${op.op} ${op.text}`)
        if (op.op !== ' ') changedShown++
        last = index
    }
    const left = changed.length - changedShown
    return left > 0 ? [...out, `… ${left} more changed lines`] : out
}
