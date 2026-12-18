// Sonolus text as the web UI turns it into words (sonolus-server-web, src/i18n/index.ts)
// Kept line for line with upstream so a diff against it stays easy.
// One change: full times are US English in UTC, not the machine's own locale and zone.
// Three inner names differ (count, text, localized), as upstream's hid outer ones.
import { Text, TextFunction } from '@sonolus/core'

/** English texts by key, as the web UI's `generate-i18n` writes them (`i18n.texts`). */
export type Texts = Readonly<Record<string, string>>

/** Where `web:build` puts those texts, next to the web UI's index.html. */
export const TEXTS_FILE = 'texts-en.json'

const locale = 'en'
const fallbackLocale = 'en'

export const createI18n = (texts: Texts, now: () => number = Date.now) => {
    const i18nMultilineText = (text: string) => text.split('\n').map(i18nText).join('\n')

    const i18nText = (key: string): string => {
        const index = key.indexOf(':')
        if (index < 0) return texts[key] ?? key

        const head = key.slice(0, index)

        const format = texts[head]
        if (format === undefined) {
            switch (head) {
                case TextFunction.Escape:
                    return escapeFormatter(key.slice(index + 1))
                case TextFunction.TimeFull:
                    return timeFullFormatter(key.slice(index + 1))
                case TextFunction.TimeRelative:
                    return timeRelativeFormatter(key.slice(index + 1))
                case TextFunction.Localize:
                    return localizeFormatter(key.slice(index + 1))
                default:
                    return key
            }
        }

        const value = i18nText(key.slice(index + 1))
        return format.includes('{0}') ? format.replace('{0}', value) : `${format}${value}`
    }

    const escapeFormatter = (value: string) => value

    const timeFullFormatter = (value: string) => {
        const time = +value
        if (!time) return value

        return new Date(time).toLocaleString('en-US', { timeZone: 'UTC' })
    }

    const timeRelativeFormatter = (value: string) => {
        const time = +value
        if (!time) return value

        let ms = time - now()

        const isFuture = ms > 0
        ms = Math.abs(ms)

        const format = (futureKey: string, pastKey: string, count: number) =>
            i18nText(isFuture ? futureKey : pastKey).replace('{0}', `${Math.floor(count)}`)

        const s = ms / 1000
        if (s < 60) return format(Text.SecondFuture, Text.SecondPast, s)

        const m = s / 60
        if (m < 60) return format(Text.MinuteFuture, Text.MinutePast, m)

        const h = m / 60
        if (h < 24) return format(Text.HourFuture, Text.HourPast, h)

        const d = h / 24
        if (d < 30) return format(Text.DayFuture, Text.DayPast, d)

        if (d < 365) return format(Text.MonthFuture, Text.MonthPast, d / 30)

        return format(Text.YearFuture, Text.YearPast, d / 365)
    }

    const localizeFormatter = (value: string) => {
        try {
            const arg: unknown = JSON.parse(value)
            if (!arg || typeof arg !== 'object' || !Object.values(arg).every((text) => typeof text === 'string')) return value

            const localized = arg as Record<string, string>
            return localized[locale] ?? localized[fallbackLocale] ?? Object.values(localized)[0] ?? ''
        } catch {
            return value
        }
    }

    return { i18nText, i18nMultilineText }
}

export type I18n = ReturnType<typeof createI18n>
