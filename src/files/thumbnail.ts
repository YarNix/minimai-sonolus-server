import sharp from 'sharp'

export const THUMBNAIL_SIZE = 400
const QUALITY = 80

/** A cover (PNG or JPEG) as a square JPEG thumbnail, center-cropped. */
export type Thumbnailer = (image: Buffer) => Promise<Buffer>

export const toThumbnail: Thumbnailer = (image) =>
    sharp(image)
        .rotate()
        .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'cover' })
        .flatten({ background: '#000000' })
        .jpeg({ quality: QUALITY, mozjpeg: true })
        .toBuffer()
