import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, it } from 'node:test'

import { stopGracefully } from '../src/stop.js'

/**
 * A server with a slow route (answers after `slowMs`) and one that never answers. `arrived` resolves once a request
 * reaches the handler: what a test waits for before it stops the server, rather than a sleep.
 */
const start = async (slowMs: number) => {
    let reached: () => void = () => undefined
    const arrived = new Promise<void>((resolve) => (reached = resolve))
    const server = createServer((req, res) => {
        reached()
        if (req.url === '/slow') setTimeout(() => res.end('done'), slowMs)
        // '/never' is left open.
    })
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
    // Taken now: a closed server has no address.
    const { port } = server.address() as AddressInfo
    return { server, arrived, url: (path: string) => `http://127.0.0.1:${port}${path}` }
}
const refused = async (url: string) =>
    fetch(url).then(
        () => false,
        () => true,
    )

describe('graceful stop', () => {
    it('lets a request in flight finish, and refuses new connections meanwhile', async () => {
        const { server, arrived, url } = await start(300)
        const inFlight = fetch(url('/slow')).then((r) => r.text())
        await arrived
        const stopped = stopGracefully(server, { graceMs: 5000 })
        assert.equal(await refused(url('/slow')), true, 'no new connections once stopping')
        assert.equal(await inFlight, 'done')
        await stopped
        assert.equal(server.listening, false)
    })
    it('cuts what is still open after the grace period', async () => {
        const { server, arrived, url } = await start(0)
        const hanging = fetch(url('/never')).then(
            () => 'answered',
            () => 'cut',
        )
        // Arrived before the stop: a request refused instead would also end 'cut', and test nothing.
        await arrived
        const began = Date.now()
        await stopGracefully(server, { graceMs: 200 })
        assert.ok(Date.now() - began < 2000, 'stops soon after the grace period')
        assert.equal(await hanging, 'cut')
    })
})
