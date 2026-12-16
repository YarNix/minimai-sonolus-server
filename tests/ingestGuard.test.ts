import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { serverRunning } from '../src/ingest/live.js'

/** An HTTP server answering every request with this status, on a free port. */
const answering = async (status: number) => {
    const server = createServer((_req, res) => res.writeHead(status).end())
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    return { port: (server.address() as AddressInfo).port, close: () => new Promise((done) => server.close(done)) }
}

/** `npm run ingest` with this config; its exit code and output. */
const ingest = (config: string, ...args: string[]) =>
    new Promise<{ code: number; output: string }>((done) =>
        execFile(
            process.execPath,
            ['--import', 'tsx', 'src/ingest/cli.ts', '--all', ...args],
            { env: { ...process.env, CONFIG: config } },
            (error, stdout, stderr) => done({ code: error ? Number(error.code ?? 1) : 0, output: stdout + stderr }),
        ),
    )

describe('npm run ingest beside a running server', () => {
    it('finds a server by any answer on its port, and none on a closed one', async () => {
        const server = await answering(503)
        assert.equal(await serverRunning({ port: server.port }), true, 'a 503 is a server too')
        assert.equal(await serverRunning({ host: '127.0.0.1', port: server.port }), true)
        await server.close()
        assert.equal(await serverRunning({ port: server.port }), false)
    })
    it('counts a server that is slow to answer (a status check can take seconds) as running', async () => {
        const server = createServer((_req, res) => void setTimeout(() => res.writeHead(200).end(), 1500))
        await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
        try {
            assert.equal(await serverRunning({ port: (server.address() as AddressInfo).port }, 300), true)
        } finally {
            server.closeAllConnections()
            await new Promise((done) => server.close(done))
        }
    })
    it('refuses while one answers, writing nothing; runs with --force', async () => {
        const server = await answering(200)
        const dir = await mkdtemp(join(tmpdir(), 'ingest-guard-'))
        const catalog = join(dir, 'catalog.json')
        const config = join(dir, 'config.json')
        await writeFile(
            config,
            JSON.stringify({
                port: server.port,
                data: { catalog, songs: resolve('fixtures/songs.sample.json'), zetaraku: resolve('fixtures/zetaraku.sample.json') },
                drive: { source: `folder:${resolve('fixtures/drive')}` },
                storage: { kind: 'disk', dir: join(dir, 'store') },
            }),
        )
        try {
            const refused = await ingest(config)
            assert.equal(refused.code, 1)
            assert.match(refused.output, new RegExp(`a server is running on :${server.port}`))
            assert.equal(existsSync(catalog), false)
            const forced = await ingest(config, '--force')
            assert.equal(forced.code, 0, forced.output)
            assert.ok(existsSync(catalog))
        } finally {
            await server.close()
        }
    })
})
