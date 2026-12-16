// Stopping the HTTP server without cutting off what it is doing: a restart or deploy (systemd sends SIGTERM) lets
// requests in flight finish, uploads included, while new connections are refused.
import type { Server } from 'node:http'

/**
 * Stops accepting connections, closes idle keep-alive ones, and waits for the requests in flight, up to `graceMs`;
 * what is still open then is cut. Resolves once the server is closed.
 */
export const stopGracefully = (server: Server, options: { graceMs?: number } = {}) =>
    new Promise<void>((done) => {
        const cut = setTimeout(() => server.closeAllConnections(), options.graceMs ?? 20_000)
        server.close(() => {
            clearTimeout(cut)
            done()
        })
        server.closeIdleConnections()
    })
