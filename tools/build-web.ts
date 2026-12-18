// Builds the web UI, Sonolus's sonolus-server-web (a static Vue app), into config.json's sonolusShare.publicPath,
// where the server serves it at `/`. It calls the API under `/sonolus/` on the same host, without web sign-in.
//
//   npm run web:build -- <checkout>                  build the checkout as it is (keeps local changes)
//   npm run web:build -- <checkout> --pull           clone the repo there, or update it, first
//   npm run web:build -- <checkout> --pull --repo <url> --ref <branch>
//
// The title, description and address (for link previews) come from config.json. The link preview's image
// (thumbnail.png) is the engine's thumbnail. Files in data/web-public (favicon.ico, thumbnail.png,
// apple-touch-icon.png) replace both. The web UI's English texts go next to it (texts-en.json), for link previews.
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

import { loadConfig } from '../src/config.js'
import { TEXTS_FILE } from '../src/sonolus/sonolusText.js'

const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        pull: { type: 'boolean', default: false },
        repo: { type: 'string', default: 'https://github.com/Sonolus/sonolus-server-web' },
        ref: { type: 'string', default: 'main' },
    },
})
const [checkout] = positionals
if (!checkout) {
    console.error('usage: npm run web:build -- <sonolus-server-web checkout> [--pull [--repo <url>] [--ref <branch>]]')
    process.exit(2)
}
const config = loadConfig()
if (config.share.mode !== 'spa')
    throw new Error('sonolusShare.mode is "redirect": browsers go to open.sonolus.com, there is nothing to build')
const src = resolve(checkout)
const out = config.share.publicPath
const { repo, ref } = options
const { address } = config
const { title, description } = config.web
const icons = resolve('./data/web-public')

const run = (command: string, args: string[], cwd?: string) => {
    const line = [command, ...args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a))].join(' ')
    console.log(`> ${line}`)
    // npm is npm.cmd on Windows, which only runs through a shell: give the shell one quoted line.
    const result =
        process.platform === 'win32'
            ? spawnSync(line, { cwd, stdio: 'inherit', shell: true })
            : spawnSync(command, args, { cwd, stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
}

const isCheckout = existsSync(join(src, '.git'))
if (options.pull) {
    if (!isCheckout) run('git', ['clone', '--branch', ref, repo, src])
    else run('git', ['pull', '--ff-only', 'origin', ref], src)
} else if (!isCheckout || !existsSync(join(src, 'package.json'))) {
    console.error(`${src} is not a sonolus-server-web checkout: give one, or add --pull to clone it there`)
    process.exit(2)
}

// Vite reads .env.local over the app's own .env (vite.config.ts: loadEnv). Values with spaces are quoted.
const env = {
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
writeFileSync(
    join(src, '.env.local'),
    Object.entries(env)
        .map(([k, v]) => `${k}=${JSON.stringify(v)}\n`)
        .join(''),
)

if (existsSync(icons)) for (const name of readdirSync(icons)) cpSync(join(icons, name), join(src, 'public', name))

run('npm', ['ci'], src)
run('npm', ['run', 'generate-i18n'], src)
run('npm', ['run', 'build'], src)

rmSync(out, { recursive: true, force: true })
cpSync(join(src, 'dist'), out, { recursive: true })
if (!existsSync(join(icons, 'thumbnail.png')))
    cpSync(fileURLToPath(import.meta.resolve('sonolus-minimai-engine/EngineThumbnail')), join(out, 'thumbnail.png'))
// The English texts generate-i18n just fetched, for the server's link previews: the same words the web UI shows.
const { i18n } = (await import(pathToFileURL(join(src, 'src/i18n/generated-en.ts')).href)) as { i18n: { texts: Record<string, string> } }
writeFileSync(join(out, TEXTS_FILE), JSON.stringify(i18n.texts))
console.log(`web UI built into ${out}`)
