import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type AddressInfo, type Socket, createServer } from 'node:net'
import { describe, it } from 'node:test'

import { openDatabase } from '../src/db/database.js'

/** A Postgres server that only signs in and answers every query with an empty result. */
const fakePostgres = async () => {
    const sockets: Socket[] = []
    const message = (type: string, body = Buffer.alloc(0)) => {
        const head = Buffer.alloc(5)
        head.write(type, 0)
        head.writeInt32BE(body.length + 4, 1)
        return Buffer.concat([head, body])
    }
    const ready = message('Z', Buffer.from('I'))
    const server = createServer((socket) => {
        sockets.push(socket)
        socket.on('error', () => undefined)
        let started = false
        socket.on('data', (data) => {
            if (!started) {
                started = true
                socket.write(Buffer.concat([message('R', Buffer.alloc(4)), ready]))
            } else if (data[0] === 'Q'.charCodeAt(0)) {
                socket.write(Buffer.concat([message('C', Buffer.from('SELECT 0\0')), ready]))
            }
        })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
        url: `postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/db?sslmode=disable`,
        /** Drops every connection, as a pooler does with idle ones. */
        reset: () => sockets.splice(0).forEach((s) => s.resetAndDestroy()),
        close: () => new Promise((resolve) => server.close(resolve)),
    }
}

describe('database', () => {
    it('survives the server dropping an idle connection, and connects again', async () => {
        const server = await fakePostgres()
        const db = await openDatabase(server.url)
        try {
            assert.deepEqual(await db.query('select 1'), [])
            server.reset()
            await new Promise((resolve) => setTimeout(resolve, 100))
            assert.deepEqual(await db.query('select 1'), [])
        } finally {
            await db.close()
            await server.close()
        }
    })
})
