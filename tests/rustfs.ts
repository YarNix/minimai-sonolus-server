// A throwaway RustFS container for the S3 contract tests. Set the STORAGE_S3_* variables to test another endpoint
// (R2, a long-running RustFS) instead; without them and without a running Docker, the S3 suite is skipped.
//
// Cleanup: the container is removed with its /data volume (the image declares one, and `docker rm` without
// --volumes leaves it behind, one per run). Containers a killed run left are labelled and removed at the next
// start. Against an external endpoint the tests work under a prefix of their own and delete it afterwards.
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'

import type { ObjectStore } from '../src/storage/objectStore.js'
import type { S3Config } from '../src/storage/s3Store.js'

const run = promisify(execFile)

export const RUSTFS_IMAGE = 'rustfs/rustfs:1.0.6'
const LABEL = 'minimai-test=rustfs'
const ACCESS_KEY = 'minimai-test'
const SECRET_KEY = 'minimai-test-secret'

/** `prefix` is where the tests may write; everything under it is theirs to delete. */
export type S3Endpoint = { config: S3Config; prefix: string; stop: () => Promise<void> }

const fromEnv = (env: NodeJS.ProcessEnv): S3Endpoint | undefined =>
    env.STORAGE_S3_ENDPOINT
        ? {
              config: {
                  endpoint: env.STORAGE_S3_ENDPOINT,
                  region: env.STORAGE_S3_REGION ?? 'us-east-1',
                  accessKeyId: env.STORAGE_S3_ACCESS_KEY_ID ?? '',
                  secretAccessKey: env.STORAGE_S3_SECRET_ACCESS_KEY ?? '',
                  bucket: env.STORAGE_S3_BUCKET ?? 'minimai-test',
              },
              prefix: `minimai-test-${randomUUID()}/`,
              stop: async () => undefined,
          }
        : undefined

const dockerRunning = () =>
    run('docker', ['info', '--format', '{{.ServerVersion}}']).then(
        () => true,
        () => false,
    )

/** Removes containers (and their volumes) that runs killed before their cleanup left behind. */
const removeLeftovers = async () => {
    const ids = (await run('docker', ['ps', '--all', '--quiet', '--filter', `label=${LABEL}`])).stdout.split(/\s+/).filter(Boolean)
    if (ids.length) await run('docker', ['rm', '--force', '--volumes', ...ids])
}

const waitUntilServing = async (endpoint: string, timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs
    for (;;) {
        // Any HTTP answer (403 for an unsigned request) means the S3 API is up.
        if (
            await fetch(endpoint).then(
                () => true,
                () => false,
            )
        )
            return
        if (Date.now() > deadline) throw new Error(`RustFS did not answer at ${endpoint} within ${timeoutMs / 1000} s`)
        await new Promise((r) => setTimeout(r, 250))
    }
}

/** The S3 endpoint to test, a RustFS container started for this run, or a reason it cannot be had. */
export const s3Endpoint = async (env = process.env): Promise<S3Endpoint | { skip: string }> => {
    const external = fromEnv(env)
    if (external) return external
    if (!(await dockerRunning())) return { skip: 'Docker is not running and STORAGE_S3_ENDPOINT is not set' }
    await removeLeftovers()
    const { stdout } = await run(
        'docker',
        [
            'run',
            '--detach',
            '--rm',
            '--label',
            LABEL,
            '--publish',
            '127.0.0.1::9000',
            '--env',
            `RUSTFS_ACCESS_KEY=${ACCESS_KEY}`,
            '--env',
            `RUSTFS_SECRET_KEY=${SECRET_KEY}`,
            RUSTFS_IMAGE,
        ],
        { timeout: 10 * 60_000 },
    ) // the first run pulls the image
    const id = stdout.trim()
    const stop = () => run('docker', ['rm', '--force', '--volumes', id]).then(() => undefined)
    try {
        const port = /:(\d+)\s*$/m.exec((await run('docker', ['port', id, '9000'])).stdout)?.[1]
        if (!port) throw new Error('RustFS container has no published port')
        const endpoint = `http://127.0.0.1:${port}`
        await waitUntilServing(endpoint, 60_000)
        return {
            config: { endpoint, region: 'us-east-1', accessKeyId: ACCESS_KEY, secretAccessKey: SECRET_KEY, bucket: 'minimai-test' },
            prefix: '',
            stop,
        }
    } catch (error) {
        await stop()
        throw error
    }
}

/** A store that keeps every key under `prefix`, so a shared bucket's other objects are never touched. */
export const underPrefix = (store: ObjectStore, prefix: string): ObjectStore => ({
    put: (key, body, opts) => store.put(prefix + key, body, opts),
    get: (key) => store.get(prefix + key),
    head: (key) => store.head(prefix + key),
    delete: (key) => store.delete(prefix + key),
    list: async (p) => (await store.list(prefix + p)).map((key) => key.slice(prefix.length)),
})

/** Deletes everything the tests wrote under `prefix` (nothing when there is no prefix: the container goes instead). */
export const clearPrefix = async (store: ObjectStore, prefix: string) => {
    if (!prefix) return
    for (const key of await store.list(prefix)) await store.delete(key)
}
