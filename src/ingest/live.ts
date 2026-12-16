// Whether a server already answers where this config would run one. `npm run ingest` writes the catalog and settles
// boards in the database; beside a running server that skips the review and leaves the server on the old catalog,
// so the CLI refuses then (the #SERVER post's Run update is the way while it runs).
import type { Config } from '../config.js'

/**
 * Whether something answers `/healthz` on the config's host and port: any answer counts, a 503 too, and so does no
 * answer within `timeoutMs` (the first status check after a quiet spell can take seconds). Only a connection that
 * fails (refused, nothing there) is no server.
 */
export const serverRunning = async (config: Pick<Config, 'host' | 'port'>, timeoutMs = 2000): Promise<boolean> => {
    // Listening on every interface (no host, or 0.0.0.0) is reached on this machine at 127.0.0.1.
    const host = !config.host || config.host === '0.0.0.0' ? '127.0.0.1' : config.host
    try {
        await fetch(`http://${host}:${config.port}/healthz`, { signal: AbortSignal.timeout(timeoutMs) })
        return true
    } catch (error) {
        return error instanceof Error && error.name === 'TimeoutError'
    }
}
