// Packs Minimai's own skins, effects and particles from an engine checkout's resources/ into config.json's
// sonolus.packPath, with @sonolus/pack. Levels, backgrounds and engines are left out (the catalog, the engine package
// and @sonolus/free-pack give those), and so are the items free-pack has (pixel, 8bit, none, ...).
//
//   npm run pack:build -- <engine checkout>
//
// Build the packs in the engine first (`python main.py all <name> <source>`; minimai/resources/flat/README.md).
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { packPath as freePackPath } from '@sonolus/free-pack'

import { loadConfig } from '../src/config.js'

const TYPES = ['skins', 'effects', 'particles'] as const

const [checkout] = process.argv.slice(2)
if (!checkout) {
    console.error('usage: npm run pack:build -- <engine checkout>')
    process.exit(2)
}
const engine = resolve(checkout)
const resources = join(engine, 'resources')
if (!existsSync(join(engine, 'minimai', 'project.py')) || !existsSync(resources)) {
    console.error(`${engine} is not a Minimai engine checkout (no minimai/project.py and resources/)`)
    process.exit(2)
}
const out = loadConfig().packDir

const freePack = JSON.parse(readFileSync(join(freePackPath, 'db.json'), 'utf8')) as Record<string, { name: string }[]>
const source = mkdtempSync(join(tmpdir(), 'minimai-pack-'))
try {
    writeFileSync(join(source, 'info.json'), JSON.stringify({ title: { en: 'Minimai' } }))
    for (const type of TYPES) {
        const free = new Set((freePack[type] ?? []).map((item) => item.name))
        const dir = join(resources, type)
        const names = existsSync(dir) ? readdirSync(dir).filter((name) => !free.has(name) && existsSync(join(dir, name, 'item.json'))) : []
        mkdirSync(join(source, type))
        for (const name of names) cpSync(join(dir, name), join(source, type, name), { recursive: true })
        console.log(`${type}: ${names.join(', ') || 'none'}`)
    }

    const cli = join(dirname(createRequire(import.meta.url).resolve('@sonolus/pack/package.json')), 'dist', 'index.js')
    rmSync(out, { recursive: true, force: true })
    const result = spawnSync(process.execPath, [cli, '-i', source, '-o', out], { stdio: 'inherit' })
    if (result.error) throw result.error
    if (result.status !== 0) process.exit(result.status ?? 1)
    console.log(`wrote ${out}`)
} finally {
    rmSync(source, { recursive: true, force: true })
}
