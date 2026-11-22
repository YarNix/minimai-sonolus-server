import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import type { Converter } from '../files/builders.js'
import { type LevelData, buildLevelData } from './level.js'

/** Gzipped level data, as Sonolus.py packages it. */
export const simaiConverter: Converter = async (maidata, inote, bpm) => gzipSync(JSON.stringify(buildLevelData(maidata, inote, bpm)))

/** SHA-1 of the level data before gzip: changes exactly when what is played changes. */
export const levelHash = (level: LevelData) => createHash('sha1').update(JSON.stringify(level)).digest('hex')
