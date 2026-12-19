// Sonolus text keys, which the app shows in the player's language
// (https://wiki.sonolus.com/custom-server-specs/misc/text-localization). Standard keys come from
// @sonolus/core; a text without one goes through ##LOCALIZE with English first (its fallback).

/** A plain text, kept from being read as a key when it starts with `#`. */
export const literal = (text: string) => (text.startsWith('#') ? `##:${text}` : text)

/** `Label: value` with a standard key as the label (`#PUBLISHED` gives `Published: …`, `公開: …`). */
export const labelled = (key: `#${string}`, value: string | number) => labelledText(key, literal(String(value)))

/** `Label: value` where the value is a text of its own (a key, `##LOCALIZE`, `##TIME_FULL`...), parsed in turn. */
export const labelledText = (key: `#${string}`, text: string) => `${key}:#SEPARATOR_COLON:${text}`

/** A key with a note after it in parentheses (`#NEWEST (#USER)`); the note is a text of its own. */
export const withNote = (key: `#${string}`, note: string) => `${key}:#SEPARATOR_SPACE:#SURROUND_PARENTHESES:${note}`

/** A text in the languages given, for what has no standard key. */
export const localized = (texts: { en: string } & Record<string, string>) => `##LOCALIZE:${JSON.stringify(texts)}`

/**
 * `Label: value` for a label with no standard key, in each language the label is given in. The value is shown as
 * written, never read as a key.
 */
export const labelledLocalized = (label: { en: string } & Record<string, string>, value: string | number) =>
    localized(Object.fromEntries(Object.entries(label).map(([language, text]) => [language, `${text}: ${value}`])) as { en: string })

/** A list item (`- text`). */
export const listItem = (text: string) => `#PREFIX_LIST:${literal(text)}`

/** A moment as the app shows it, relative to now (`in 5 days`, `2 hours ago`); alone on its line or last in a key chain. */
export const timeRelative = (ms: number) => `##TIME_RELATIVE:${ms}`
/** A moment as the app shows it, in full. */
export const timeFull = (ms: number) => `##TIME_FULL:${ms}`
