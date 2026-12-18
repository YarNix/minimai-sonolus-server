// A song's background, made from its cover as minimai makes one for a chart folder with only a cover
// (build_level_background in minimai/test_level.py): a centred square, cut into a circle, transparent outside it.
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'

import sharp from 'sharp'

import { objectName } from './keys.js'

/** The largest a background's image is (a square). */
export const BACKGROUND_SIZE = 1024

/** A cover (PNG or JPEG) as a background image: a PNG square of at most BACKGROUND_SIZE px, a circle inside it. */
export type Backgrounder = (cover: Buffer) => Promise<Buffer>

export const toBackground: Backgrounder = async (cover) => {
    const image = sharp(cover).rotate()
    const { width, height } = await image.metadata()
    // Never enlarged: a cover smaller than BACKGROUND_SIZE keeps its shorter side.
    const size = Math.min(width, height, BACKGROUND_SIZE)
    const square = await image.resize(size, size, { fit: 'cover' }).ensureAlpha().png().toBuffer()
    const circle = Buffer.from(
        `<svg width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="#fff"/></svg>`,
    )
    return sharp(square)
        .composite([{ input: circle, blend: 'dest-in' }])
        .png()
        .toBuffer()
}

/** A constant file every song's background shares, served from memory: gzipped JSON, keyed by its SHA-1. */
export type ConstantFile = { key: string; body: Buffer; contentType: string }

const constant = (value: unknown): ConstantFile => {
    const body = gzipSync(JSON.stringify(value))
    return { key: createHash('sha1').update(body).digest('hex'), body, contentType: 'application/octet-stream' }
}

/** How the image is drawn: a square, fitted inside the screen, on black. */
export const BACKGROUND_DATA = constant({ aspectRatio: 1, fit: 'contain', color: '#000' })

/** The scope songs' backgrounds share their settings in: every background of it, minimai's own levels' included. */
export const BACKGROUND_SCOPE = 'maimai'

/** The player's settings: no blur, and a mask that darkens the image under the notes. */
export const BACKGROUND_CONFIGURATION = constant({ scope: BACKGROUND_SCOPE, blur: 0, mask: '#000000A0' })

/** The constant files by object name, for the file route. */
export const BACKGROUND_CONSTANTS: ReadonlyMap<string, ConstantFile> = new Map([
    [objectName('background_data', BACKGROUND_DATA.key), BACKGROUND_DATA],
    [objectName('background_configuration', BACKGROUND_CONFIGURATION.key), BACKGROUND_CONFIGURATION],
])
