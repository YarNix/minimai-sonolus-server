import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, it } from 'node:test'
import { gunzipSync } from 'node:zlib'

import sharp from 'sharp'

import {
    BACKGROUND_CONFIGURATION,
    BACKGROUND_CONSTANTS,
    BACKGROUND_DATA,
    BACKGROUND_SCOPE,
    BACKGROUND_SIZE,
    toBackground,
} from '../src/files/background.js'

/** A `width` by `height` image, red on the left half and blue on the right. */
const image = (width: number, height: number, format: 'png' | 'jpeg') =>
    sharp({ create: { width, height, channels: 3, background: '#0000ff' } })
        .composite([{ input: { create: { width: Math.floor(width / 2), height, channels: 3, background: '#ff0000' } }, left: 0, top: 0 }])
        .toFormat(format)
        .toBuffer()

const pixel = async (png: Buffer, x: number, y: number) => {
    const { data, info } = await sharp(png).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    const i = (y * info.width + x) * info.channels
    return [data[i]!, data[i + 1]!, data[i + 2]!, data[i + 3]!] as const
}

describe('background images', () => {
    it(`makes a PNG square of at most ${BACKGROUND_SIZE} px from a larger cover`, async () => {
        const meta = await sharp(await toBackground(await image(1500, 1200, 'jpeg'))).metadata()
        assert.deepEqual([meta.format, meta.width, meta.height, meta.hasAlpha], ['png', BACKGROUND_SIZE, BACKGROUND_SIZE, true])
    })
    it('keeps a smaller cover at its shorter side, never enlarged', async () => {
        const meta = await sharp(await toBackground(await image(300, 200, 'png'))).metadata()
        assert.deepEqual([meta.width, meta.height], [200, 200])
    })
    it('cuts a circle: transparent in the corners, opaque inside', async () => {
        const background = await toBackground(await image(400, 400, 'png'))
        assert.equal((await pixel(background, 2, 2))[3], 0, 'top-left corner')
        assert.equal((await pixel(background, 397, 397))[3], 0, 'bottom-right corner')
        assert.equal((await pixel(background, 200, 10))[3], 255, 'inside, near the top edge')
    })
    it('crops a wide cover at its center', async () => {
        // 1200x400: the center square spans x 400..800, half red, half blue.
        const background = await toBackground(await image(1200, 400, 'jpeg'))
        const [r1, , b1] = await pixel(background, 40, 200)
        const [r2, , b2] = await pixel(background, 360, 200)
        assert.ok(r1 > 200 && b1 < 60, 'left side red')
        assert.ok(b2 > 200 && r2 < 60, 'right side blue')
    })
    it('rejects bytes that are not an image', async () => assert.rejects(toBackground(Buffer.from('not an image'))))
})

describe('background constant files', () => {
    const json = (body: Buffer) => JSON.parse(gunzipSync(body).toString('utf8')) as unknown
    it("are minimai's data, and its configuration in the songs' scope with a darker mask", () => {
        assert.deepEqual(json(BACKGROUND_DATA.body), { aspectRatio: 1, fit: 'contain', color: '#000' })
        assert.deepEqual(json(BACKGROUND_CONFIGURATION.body), { scope: BACKGROUND_SCOPE, blur: 0, mask: '#000000A0' })
    })
    it('are keyed by their SHA-1, and found by object name', () => {
        for (const file of [BACKGROUND_DATA, BACKGROUND_CONFIGURATION])
            assert.equal(file.key, createHash('sha1').update(file.body).digest('hex'))
        assert.deepEqual(
            [...BACKGROUND_CONSTANTS.keys()],
            [`background/data/${BACKGROUND_DATA.key}`, `background/configuration/${BACKGROUND_CONFIGURATION.key}`],
        )
    })
})
