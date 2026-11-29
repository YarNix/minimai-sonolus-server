import { buildLevelData, levelBody } from 'sonolus-minimai-engine'

import type { Converter } from '../files/builders.js'

/** The engine package's converter as the builders call it: a chart of a maidata to its gzipped level data. */
export const simaiConverter: Converter = async (maidata, inote, bpm) => levelBody(buildLevelData(maidata, inote, bpm))
