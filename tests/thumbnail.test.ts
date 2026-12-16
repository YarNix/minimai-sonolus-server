import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import sharp from 'sharp'

import { THUMBNAIL_SIZE, toThumbnail } from '../src/files/thumbnail.js'

/** A `width` by `height` image, red on the left half and blue on the right. */
const image = (width: number, height: number, format: 'png' | 'jpeg', alpha = false) =>
    sharp({ create: { width, height, channels: alpha ? 4 : 3, background: alpha ? { r: 0, g: 0, b: 0, alpha: 0 } : '#0000ff' } })
        .composite(
            alpha
                ? []
                : [{ input: { create: { width: Math.floor(width / 2), height, channels: 3, background: '#ff0000' } }, left: 0, top: 0 }],
        )
        .toFormat(format)
        .toBuffer()

const pixel = async (jpeg: Buffer, x: number, y: number) => {
    const { data, info } = await sharp(jpeg).raw().toBuffer({ resolveWithObject: true })
    const i = (y * info.width + x) * info.channels
    return [data[i]!, data[i + 1]!, data[i + 2]!] as const
}

describe('cover thumbnails', () => {
    it(`makes a ${THUMBNAIL_SIZE} px square JPEG from a PNG`, async () => {
        const thumb = await toThumbnail(await image(1000, 1000, 'png'))
        const meta = await sharp(thumb).metadata()
        assert.deepEqual([meta.format, meta.width, meta.height], ['jpeg', THUMBNAIL_SIZE, THUMBNAIL_SIZE])
    })
    it('crops a wide cover at its center', async () => {
        // 1200x400: the center square spans x 400..800, half red, half blue.
        const thumb = await toThumbnail(await image(1200, 400, 'jpeg'))
        const [r1, , b1] = await pixel(thumb, 20, 192)
        const [r2, , b2] = await pixel(thumb, THUMBNAIL_SIZE - 20, 192)
        assert.ok(r1 > 200 && b1 < 60, 'left side red')
        assert.ok(b2 > 200 && r2 < 60, 'right side blue')
    })
    it('enlarges a small cover', async () =>
        assert.equal((await sharp(await toThumbnail(await image(100, 100, 'png'))).metadata()).width, THUMBNAIL_SIZE))
    it('puts a transparent cover on black', async () => {
        const [r, g, b] = await pixel(await toThumbnail(await image(400, 400, 'png', true)), THUMBNAIL_SIZE - 10, 10)
        assert.ok(r < 20 && g < 20 && b < 20)
    })
    it('rejects bytes that are not an image', async () => assert.rejects(toThumbnail(Buffer.from('not an image'))))
})
