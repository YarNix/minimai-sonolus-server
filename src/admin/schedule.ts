// A schedule such as `sun 04:00` (weekly) or `03:00` (daily), in UTC, for maintenance and cleanup.

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

/** A UTC time, on one day of the week, or every day without `day`. */
export type Schedule = { day?: number; hour: number; minute: number }

/** `sun 04:00`, `Mon 23:30`, `03:00`. Throws on anything else, naming `key`, so a typo fails at startup. */
export const parseSchedule = (spec: string, key: string): Schedule => {
    const m = /^\s*(?:([a-z]{3})[a-z]*\s+)?(\d{1,2}):(\d{2})\s*$/i.exec(spec)
    const day = m?.[1] === undefined ? undefined : DAYS.indexOf(m[1].toLowerCase())
    const hour = Number(m?.[2])
    const minute = Number(m?.[3])
    if (!m || day === -1 || hour > 23 || minute > 59) throw new Error(`${key} must look like "03:00" or "sun 04:00" (UTC), not "${spec}"`)
    return { ...(day === undefined ? {} : { day }), hour, minute }
}

const period = (s: Schedule) => (s.day === undefined ? 1 : 7)

/** The first time strictly after `after` that matches the schedule. */
export const nextRun = (s: Schedule, after: Date) => {
    const next = new Date(after)
    next.setUTCHours(s.hour, s.minute, 0, 0)
    if (s.day !== undefined) next.setUTCDate(next.getUTCDate() + ((s.day - next.getUTCDay() + 7) % 7))
    if (next <= after) next.setUTCDate(next.getUTCDate() + period(s))
    return next
}

/** The last time at or before `at` that matches the schedule. */
export const previousRun = (s: Schedule, at: Date) => {
    const previous = nextRun(s, at)
    previous.setUTCDate(previous.getUTCDate() - period(s))
    return previous
}

/** Runs `job` at every scheduled time; `onNext` hears each next time. Returns a function that stops it. */
export const startSchedule = (
    s: Schedule,
    job: () => void,
    options: { now?: () => Date; onNext?: (at: Date) => void; setTimer?: (fn: () => void, ms: number) => () => void } = {},
) => {
    const now = options.now ?? (() => new Date())
    const setTimer =
        options.setTimer ??
        ((fn, ms) => {
            const timer = setTimeout(fn, ms)
            timer.unref()
            return () => clearTimeout(timer)
        })
    let cancel: () => void = () => undefined
    const arm = () => {
        const at = nextRun(s, now())
        options.onNext?.(at)
        cancel = setTimer(() => {
            job()
            arm()
        }, at.getTime() - now().getTime())
    }
    arm()
    return () => cancel()
}
