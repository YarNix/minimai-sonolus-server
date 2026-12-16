import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { SingleFlight } from '../src/files/singleFlight.js'

describe('SingleFlight', () => {
    it('runs one task for many simultaneous callers', async () => {
        const flight = new SingleFlight()
        let runs = 0
        const task = async () => {
            runs++
            await new Promise((r) => setTimeout(r, 20))
            return 'done'
        }
        const results = await Promise.all(Array.from({ length: 10 }, () => flight.run('k', task)))
        assert.equal(runs, 1)
        assert.deepEqual(new Set(results), new Set(['done']))
    })
    it('runs again after a task finishes', async () => {
        const flight = new SingleFlight()
        let runs = 0
        await flight.run('k', async () => void runs++)
        await flight.run('k', async () => void runs++)
        assert.equal(runs, 2)
    })
    it('shares a failure with the waiters and then forgets it', async () => {
        const flight = new SingleFlight()
        const failing = () => flight.run('k', async () => Promise.reject(new Error('boom')))
        const outcomes = await Promise.allSettled([failing(), failing()])
        assert.deepEqual(
            outcomes.map((o) => o.status),
            ['rejected', 'rejected'],
        )
        assert.equal(await flight.run('k', async () => 'ok'), 'ok')
    })
    it('keeps different keys apart', async () => {
        const flight = new SingleFlight()
        let runs = 0
        await Promise.all(['a', 'b'].map((k) => flight.run(k, async () => void runs++)))
        assert.equal(runs, 2)
    })
})
