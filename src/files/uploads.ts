// An admin's uploaded file, made into the file served, the same way Drive's are: music as MP3 (an MP3 kept as it
// is), a cover through the thumbnail recipe, a preview in the previews' encoding (not cut), level data gzipped. A
// file the tools can't read is refused, and so is level data the engine can't play.
import { gunzipSync, gzipSync } from 'node:zlib'

import type { NoteCounts } from '../catalog/schema.js'
import { countNotes, isArchetype, notesHash, totalNotes } from 'sonolus-minimai-engine'
import type { OverrideField } from '../db/overrides.js'
import type { Backgrounder } from './background.js'
import type { AudioTools } from './builders.js'
import type { Thumbnailer } from './thumbnail.js'

/** The tools that process uploads; `background` makes a song's background from its uploaded cover. */
export type UploadTools = { audio?: AudioTools; thumbnail?: Thumbnailer; background?: Backgrounder }

/** What an admin uploads: a song's music, cover or preview, or a level's data. */
export type UploadField = OverrideField | 'data'

/** An uploaded file that can't be served: not audio or not an image, or no tool to read it. */
export class UploadError extends Error {}

/** What a level's data has the player do: the notes hash its board goes by, and the note counts. */
export type LevelFacts = { notesHash: string; notes: NoteCounts }

const isMp3 = (bytes: Buffer) => bytes.subarray(0, 3).toString('latin1') === 'ID3' || (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0)
const isGzip = (bytes: Buffer) => bytes[0] === 0x1f && bytes[1] === 0x8b

/** The archetypes Sonolus itself defines, which level data may use beside the engine's. */
const BUILT_IN_ARCHETYPES: ReadonlySet<string> = new Set(['#BPM_CHANGE', '#TIMESCALE_GROUP', '#TIMESCALE_CHANGE'])

/**
 * Reads level data (gzipped or not) for what it has the player do. Refused unless it is the level data JSON, every
 * entity is one of the engine's archetypes (or Sonolus's own), and it has notes to score.
 */
export const readLevelData = (body: Buffer): LevelFacts => {
    let level: unknown
    try {
        level = JSON.parse((isGzip(body) ? gunzipSync(body) : body).toString('utf8'))
    } catch {
        throw new UploadError('data: not level data (gzipped JSON)')
    }
    const { bgmOffset, entities } = (level ?? {}) as { bgmOffset?: unknown; entities?: unknown }
    if (typeof bgmOffset !== 'number' || !Array.isArray(entities)) throw new UploadError('data: not level data (no bgmOffset or entities)')
    for (const entity of entities as unknown[]) {
        const archetype = (entity as { archetype?: unknown } | null)?.archetype
        if (typeof archetype !== 'string') throw new UploadError('data: an entity without an archetype')
        if (!isArchetype(archetype) && !BUILT_IN_ARCHETYPES.has(archetype))
            throw new UploadError(`data: the engine has no archetype ${archetype}`)
        const data = (entity as { data?: unknown }).data
        if (data !== undefined && !Array.isArray(data)) throw new UploadError(`data: a ${archetype} with data that is not a list`)
    }
    const checked = level as { entities: { archetype: string }[] }
    const notes = countNotes(checked.entities)
    if (totalNotes(notes) === 0) throw new UploadError('data: no notes to score')
    return { notesHash: notesHash(checked), notes }
}

export const processUpload = async (
    field: UploadField,
    original: Buffer,
    tools: UploadTools,
): Promise<{ body: Buffer; contentType: string; facts?: LevelFacts }> => {
    const { audio, thumbnail } = tools
    try {
        switch (field) {
            case 'bgm':
                if (isMp3(original)) return { body: original, contentType: 'audio/mpeg' }
                if (!audio) throw new UploadError('music other than MP3 needs ffmpeg (FFMPEG)')
                return { body: await audio.toMp3(original, 'bin'), contentType: 'audio/mpeg' }
            case 'preview':
                if (!audio) throw new UploadError('previews need ffmpeg (FFMPEG)')
                return { body: await audio.encodePreview(original, 'bin'), contentType: 'audio/mpeg' }
            case 'cover':
                if (!thumbnail) throw new UploadError('covers need the thumbnail tool')
                return { body: await thumbnail(original), contentType: 'image/jpeg' }
            case 'data': {
                const facts = readLevelData(original)
                return { body: isGzip(original) ? original : gzipSync(original), contentType: 'application/octet-stream', facts }
            }
        }
    } catch (error) {
        if (error instanceof UploadError) throw error
        throw new UploadError(`${field}: ${error instanceof Error ? error.message : String(error)}`)
    }
}
