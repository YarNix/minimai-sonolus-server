// Runs a Python tool that imports the Minimai engine, from your own checkout of it:
//
//     MINIMAI_DIR=<path to your minimai checkout> npm run engine:archetypes
//
// MINIMAI_PYTHON picks the interpreter (one with the engine's dependencies, Sonolus.py among them); by
// default the checkout's .venv, else `python` on the PATH.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

const [script, ...args] = process.argv.slice(2)
const engineDir = process.env.MINIMAI_DIR
if (!script) throw new Error('usage: engine-tool.ts <tool.py> [args...]')
if (!engineDir) {
    console.error('Set MINIMAI_DIR to your checkout of the Minimai engine (and MINIMAI_PYTHON if its Python is not in its .venv).')
    process.exit(2)
}
const engine = resolve(engineDir)
if (!existsSync(join(engine, 'minimai'))) {
    console.error(`${engine} has no minimai package: MINIMAI_DIR must point to the engine checkout`)
    process.exit(2)
}

const venv = [join(engine, '.venv', 'Scripts', 'python.exe'), join(engine, '.venv', 'bin', 'python')].find(existsSync)
const python = process.env.MINIMAI_PYTHON ?? venv ?? 'python'
const result = spawnSync(python, [resolve('tools', script), engine, ...args], { stdio: 'inherit' })
if (result.error) throw result.error
process.exit(result.status ?? 1)
