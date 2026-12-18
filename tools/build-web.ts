// Builds the web UI, Sonolus's sonolus-server-web (a static Vue app), into config.json's sonolusShare.publicPath,
// where the server serves it at `/`. It calls the API under `/sonolus/` on the same host, without web sign-in.
//
//   npm run web:build                 build the submodule, vendor/sonolus-server-web (git submodule update --init)
//   npm run web:build -- <checkout>   build another checkout as it is
//
// The deploy runs it when the submodule, this tool or the dependencies change. The checkout is left as it was: the
// settings go to Vite as environment variables, and what we add goes into the build, not the checkout:
// - the title, description and address (for link previews), from config.json;
// - the server's thumbnail (the engine's) as the link preview image, with the favicon and apple-touch-icon made from
//   it; files in data/web-public (favicon.ico, thumbnail.png, apple-touch-icon.png) replace them;
// - a style hiding the sign-in button (there is no web sign-in);
// - the English texts the build fetched (texts-en.json), for the server's link previews.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import sharp from 'sharp'

import { loadConfig } from '../src/config.js'
import { TEXTS_FILE } from '../src/sonolus/sonolusText.js'

const SUBMODULE = 'vendor/sonolus-server-web'

/** The favicon's sizes: tabs, taskbars and shortcuts. */
const FAVICON_SIZES = [16, 32, 48] as const

/** An ICO file holding PNG images (every current browser reads them), in the order given. */
const icoFromPngs = (images: { size: number; png: Buffer }[]) => {
    if (images.length === 0) throw new Error('an icon needs at least one image')
    const header = Buffer.alloc(6 + 16 * images.length)
    header.writeUInt16LE(0, 0)
    header.writeUInt16LE(1, 2)
    header.writeUInt16LE(images.length, 4)
    let offset = header.length
    images.forEach(({ size, png }, i) => {
        if (!Number.isInteger(size) || size < 1 || size > 256) throw new Error(`an icon image can't be ${size} pixels`)
        const at = 6 + 16 * i
        header.writeUInt8(size === 256 ? 0 : size, at)
        header.writeUInt8(size === 256 ? 0 : size, at + 1)
        header.writeUInt16LE(1, at + 4)
        header.writeUInt16LE(32, at + 6)
        header.writeUInt32LE(png.length, at + 8)
        header.writeUInt32LE(offset, at + 12)
        offset += png.length
    })
    return Buffer.concat([header, ...images.map((image) => image.png)])
}

/** The image at `size` pixels square: the whole of it, centred on transparency when it isn't square. */
const squarePng = (image: Buffer, size: number) =>
    sharp(image)
        .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer()

/** favicon.ico and apple-touch-icon.png (180 pixels, iOS's home screen) from the server's thumbnail. */
const siteIcons = async (thumbnail: Buffer) => ({
    'favicon.ico': icoFromPngs(await Promise.all(FAVICON_SIZES.map(async (size) => ({ size, png: await squarePng(thumbnail, size) })))),
    'apple-touch-icon.png': await squarePng(thumbnail, 180),
})

/** The greyed-out sign-in button on the home page (ServerInfoButton.vue, without VITE_WEB_AUTH): only it has all of these. */
const SIGN_IN_STYLE = '<style data-minimai="hide-sign-in">div[inert].w-120.flex-col.bg-button-disabled{display:none}</style>'

/** index.html with the style that hides the sign-in button, once. */
const hideSignIn = (html: string) => {
    if (html.includes(SIGN_IN_STYLE)) return html
    if (!html.includes('</head>')) throw new Error('index.html has no </head>')
    return html.replace('</head>', () => `${SIGN_IN_STYLE}</head>`)
}

const [checkout = SUBMODULE, ...rest] = process.argv.slice(2)
if (rest.length > 0 || checkout.startsWith('-')) {
    console.error('usage: npm run web:build [-- <sonolus-server-web checkout>]')
    process.exit(2)
}
const config = loadConfig()
if (config.share.mode !== 'spa')
    throw new Error('sonolusShare.mode is "redirect": browsers go to open.sonolus.com, there is nothing to build')
const src = resolve(checkout)
const out = resolve(config.share.publicPath)
const { address } = config
const { title, description } = config.web
const overrides = resolve('./data/web-public')

if (!existsSync(join(src, 'package.json'))) {
    const hint = checkout === SUBMODULE ? ': run git submodule update --init' : ''
    console.error(`${src} is not a sonolus-server-web checkout${hint}`)
    process.exit(2)
}

// Vite takes VITE_ variables from the environment over the app's .env files (vite.config.ts: loadEnv).
const env = {
    ...process.env,
    VITE_BASE_URL: '/',
    VITE_TITLE: title,
    VITE_DESCRIPTION: description,
    VITE_THEME_COLOR: '#000020',
    VITE_OG_SITE_NAME: title,
    VITE_OG_TITLE: title,
    VITE_OG_DESCRIPTION: description,
    VITE_OG_IMAGE: `${address}/thumbnail.png`,
    VITE_OG_URL: address,
}

const run = (command: string, args: string[]) => {
    const line = [command, ...args].join(' ')
    console.log(`> ${line}`)
    // npm is npm.cmd on Windows, which only runs through a shell.
    const result =
        process.platform === 'win32'
            ? spawnSync(line, { cwd: src, env, stdio: 'inherit', shell: true })
            : spawnSync(command, args, { cwd: src, env, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
}

// The build tools are the app's dev dependencies: installed even where npm omits those by default.
run('npm', ['ci', '--include=dev', '--no-audit', '--no-fund'])
run('npm', ['run', 'generate-i18n'])
run('npm', ['run', 'build'])

// Put together beside the old build, then swapped in, so the server never serves a half-copied web UI.
const next = `${out}.next`
rmSync(next, { recursive: true, force: true })
cpSync(join(src, 'dist'), next, { recursive: true })

const thumbnail = readFileSync(fileURLToPath(import.meta.resolve('sonolus-minimai-engine/EngineThumbnail')))
writeFileSync(join(next, 'thumbnail.png'), thumbnail)
for (const [name, data] of Object.entries(await siteIcons(thumbnail))) writeFileSync(join(next, name), data)
if (existsSync(overrides)) for (const name of readdirSync(overrides)) cpSync(join(overrides, name), join(next, name))

const index = join(next, 'index.html')
writeFileSync(index, hideSignIn(readFileSync(index, 'utf8')))

// The English texts generate-i18n just fetched: the same words the web UI shows.
const { i18n } = (await import(pathToFileURL(join(src, 'src/i18n/generated-en.ts')).href)) as { i18n: { texts: Record<string, string> } }
writeFileSync(join(next, TEXTS_FILE), JSON.stringify(i18n.texts))

const old = `${out}.old`
rmSync(old, { recursive: true, force: true })
if (existsSync(out)) renameSync(out, old)
renameSync(next, out)
rmSync(old, { recursive: true, force: true })
console.log(`web UI built into ${out}`)
