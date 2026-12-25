// Every text of ours the player sees in more than one language, kept together. Texts Sonolus has a key for
// (`#COMBO`, `#VERSION`...) are used as keys where they are shown; src/sonolus/text.ts has the helpers that
// turn these into Sonolus text.

/** A text in English (the fallback) and Japanese. */
export type Localized = { en: string; ja: string }

/** Note kinds. Sonolus has `#TAP`... but not Touch or Break, so all five are ours, to stay alike. */
export const NOTE_NAMES = {
    tap: { en: 'Tap', ja: 'タップ' },
    hold: { en: 'Hold', ja: 'ホールド' },
    slide: { en: 'Slide', ja: 'スライド' },
    touch: { en: 'Touch', ja: 'タッチ' },
    break: { en: 'Break', ja: 'ブレイク' },
} as const satisfies Record<string, Localized>

/** The word in `Tap: 200 [actual 210]`, a chart's own count beside zetaraku's. */
export const ACTUAL: Localized = { en: 'actual', ja: '実際' }

const EM_SPACE = String.fromCodePoint(0x2003)

/**
 * Indents the Break row's second and third lines in a replay to about under the first's numbers: em spaces,
 * as wide as the label in a proportional font ("Break: " about 3 em, "ブレイク: " about 4).
 */
export const BREAK_INDENT: Localized = { en: EM_SPACE.repeat(3), ja: EM_SPACE.repeat(4) }

/** The game's regions, for the search form's region filter. */
export const REGION_NAMES = {
    jp: { en: 'Japan', ja: '日本版' },
    intl: { en: 'International', ja: '海外版' },
    usa: { en: 'USA', ja: 'アメリカ版' },
    cn: { en: 'China', ja: '中国版' },
} as const satisfies Record<string, Localized>

export const inRegion = (name: Localized): Localized => ({ en: `In ${name.en}`, ja: `${name.ja}にあり` })
export const notInRegion = (name: Localized): Localized => ({ en: `Not in ${name.en}`, ja: `${name.ja}になし` })

export const BPM_FROM: Localized = { en: 'Minimum BPM', ja: '最小BPM' }
export const BPM_TO: Localized = { en: 'Maximum BPM', ja: '最大BPM' }

/** The replay search's DX score sorts: Sonolus has no key for DX score. */
export const DX_SCORE_HIGH: Localized = { en: 'DX Score (Descending)', ja: 'でらっくスコア (降順)' }
export const DX_SCORE_LOW: Localized = { en: 'DX Score (Ascending)', ja: 'でらっくスコア (昇順)' }

/** A player's rating and clears: Sonolus's `#RATING` and `#LEVEL` read as a level's difficulty in some languages. */
export const RATING: Localized = { en: 'Rating', ja: 'レーティング' }
export const LEVELS_CLEARED: Localized = { en: 'Levels Cleared', ja: 'クリアした譜面' }

/** Banning a player: the action, its form, and what a banned player and a moderator are shown. */
export const BAN: Localized = { en: 'Ban', ja: '禁止' }
export const UNBAN: Localized = { en: 'Unban', ja: '禁止を解除' }
export const BAN_DURATION: Localized = { en: 'Duration', ja: '期間' }
export const BAN_DURATIONS = {
    day: { en: '1 day', ja: '1日' },
    week: { en: '7 days', ja: '7日' },
    month: { en: '30 days', ja: '30日' },
    permanent: { en: 'Permanent', ja: '無期限' },
} as const satisfies Record<string, Localized>
export const bannedUntil = (date: string): Localized => ({
    en: `You are banned from submitting replays until ${date}.`,
    ja: `${date}までリプレイの送信を禁止されています。`,
})
export const BANNED_FOR_GOOD: Localized = { en: 'You are banned from submitting replays.', ja: 'リプレイの送信を禁止されています。' }
export const PLAY_SIGNED_OUT: Localized = { en: 'You can still play while signed out.', ja: 'サインアウトしたままプレイできます。' }
export const bannedUntilLine = (date: string): Localized => ({ en: `Banned until ${date}`, ja: `${date}まで禁止` })
export const BANNED_PERMANENTLY: Localized = { en: 'Banned until unbanned', ja: '解除まで禁止' }
/** The ban form's toggle that also deletes the player's replays. */
export const DELETE_REPLAY: Localized = { en: 'Delete Replay', ja: 'リプレイを削除' }
/** The unban form's toggle that restores the replays the ban deleted. */
export const RESTORE_REPLAY: Localized = { en: 'Restore Replay', ja: 'リプレイを復元' }
/** A profile's action for a record whose replay is gone. */
export const REMOVE_RECORD: Localized = { en: 'Remove Record', ja: '記録を削除' }

/** The utage chart type: 宴 for Japanese players. */
export const UTAGE_TYPE: Localized = { en: 'Utage', ja: '宴' }
/** A level the converter can't build, and one whose note counts differ from the official ones: tags and search kinds. */
export const UNBUILDABLE: Localized = { en: 'Unbuildable', ja: '変換不可' }
export const NOTES_DIFF: Localized = { en: 'Notes Diff', ja: 'ノーツ数の差異' }

/** Categories SEGA's international version renames (Japanese, then its name there); the others keep their names. */
export const CATEGORY_NAMES_INTL: Record<string, string> = {
    'POPS＆アニメ': 'POPS＆ANIME',
    'ゲーム＆バラエティ': 'GAME＆VARIETY',
    'niconico＆ボーカロイド': 'niconico＆VOCALOID™',
}

/** The Japanese category for Japanese players, the international version's name for everyone else. */
export const categoryName = (category: string): Localized | undefined =>
    CATEGORY_NAMES_INTL[category] ? { en: CATEGORY_NAMES_INTL[category], ja: category } : undefined

/**
 * Sonolus keys for the difficulties that have one. Not used: Basic and Re:Master have none, and difficulty
 * names are shown all localized or none, so they stay as SLOT_LABELS.
 */
export const SLOT_TEXTS: Record<string, string> = { easy: '#EASY', advanced: '#ADVANCED', expert: '#EXPERT', master: '#MASTER' }
