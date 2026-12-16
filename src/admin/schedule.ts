// A weekly schedule such as `sun 04:00` (UTC), for maintenance.

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

export type Weekly = { day: number; hour: number; minute: number }

/** `sun 04:00`, `Mon 23:30`: a day and a UTC time. Throws on anything else, so a typo fails at startup. */
export const parseWeekly = (spec: string): Weekly => {
    const m = /^\s*([a-z]{3})[a-z]*\s+(\d{1,2}):(\d{2})\s*$/i.exec(spec)
    const day = m ? DAYS.indexOf(m[1]!.toLowerCase()) : -1
    const hour = Number(m?.[2])
    const minute = Number(m?.[3])
    if (!m || day < 0 || hour > 23 || minute > 59)
        throw new Error(`admin.maintenanceSchedule must look like "sun 04:00" (UTC), not "${spec}"`)
    return { day, hour, minute }
}

/** The first time strictly after `after` that matches the schedule. */
export const nextRun = (weekly: Weekly, after: Date) => {
    const next = new Date(after)
    next.setUTCHours(weekly.hour, weekly.minute, 0, 0)
    next.setUTCDate(next.getUTCDate() + ((weekly.day - next.getUTCDay() + 7) % 7))
    if (next <= after) next.setUTCDate(next.getUTCDate() + 7)
    return next
}

/** Runs `job` at every scheduled time; `onNext` hears each next time. Returns a function that stops it. */
export const startWeekly = (
    weekly: Weekly,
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
        const at = nextRun(weekly, now())
        options.onNext?.(at)
        cancel = setTimer(() => {
            job()
            arm()
        }, at.getTime() - now().getTime())
    }
    arm()
    return () => cancel()
}
