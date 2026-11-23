import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import type { Converter } from '../files/builders.js'
import { type LevelData, buildLevelData } from './level.js'

/** Level data gzipped, as Sonolus.py packages it: the bytes served. */
export const levelBody = (level: LevelData) => gzipSync(JSON.stringify(level))

export const simaiConverter: Converter = async (maidata, inote, bpm) => levelBody(buildLevelData(maidata, inote, bpm))

/** SHA-1 of the level data before gzip: changes exactly when what is played changes. */
export const levelHash = (level: LevelData) => createHash('sha1').update(JSON.stringify(level)).digest('hex')
