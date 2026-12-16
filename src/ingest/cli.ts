import { createDrive, createStore, loadConfig } from '../config.js'
import { openConfiguredDatabase } from '../db/index.js'
import { serverRunning } from './live.js'
import { runIngest } from './run.js'

const main = async () => {
    const args = new Set(process.argv.slice(2))
    const config = loadConfig()
    if (!args.has('--force') && (await serverRunning(config))) {
        console.error(`a server is running on :${config.port}; use the #SERVER post's Run update, or --force`)
        process.exit(1)
    }
    const db = await openConfiguredDatabase(config)
    const { report } = await runIngest(
        config,
        { drive: createDrive(config), store: await createStore(config), db },
        { all: args.has('--all'), refresh: args.has('--refresh') },
    ).finally(() => db?.close())
    console.table(
        report.map((r) => ({
            song: r.songKey || r.title,
            charts: r.charts,
            track: r.track,
            demoSeek: r.demoSeek ?? '-',
            extensions: r.extensions ?? '-',
            warnings: r.warnings.join('; '),
        })),
    )
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error)
    process.exit(1)
})
