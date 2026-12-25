// A random search's pages: Sonolus's cursor pagination, the cursor carrying the shuffle's seed and where the next
// page starts, so every page of one search comes from one order and nothing is kept on the server.

/** Where a random list is: the shuffle's seed and the offset of the page asked for. */
export type RandomCursor = { seed: number; offset: number }

const PER_PAGE = 20
const MAX_SEED = 2 ** 32 - 1
const CURSOR = /^(\d{1,10})\.(\d{1,7})$/

/** A cursor of ours, `<seed>.<offset>`; anything else is none. */
export const readCursor = (cursor: string | undefined): RandomCursor | undefined => {
    const match = CURSOR.exec(cursor ?? '')
    if (!match) return undefined
    const seed = Number(match[1])
    return seed <= MAX_SEED ? { seed, offset: Number(match[2]) } : undefined
}

/** The page at the cursor, in cursor pagination (a negative page count), naming the next page while there is one. */
export const randomPage = <T>(items: T[], at: RandomCursor) => {
    const next = at.offset + PER_PAGE
    return {
        pageCount: -1,
        items: items.slice(at.offset, next),
        cursor: next < items.length ? `${at.seed}.${next}` : undefined,
    }
}
