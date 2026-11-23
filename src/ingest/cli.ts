import '../env.js'
import { createDrive, createStore, loadConfig } from '../config.js'
import { openConfiguredDatabase } from '../db/index.js'
import { runIngest } from './run.js'

const main = async () => {
    const args = new Set(process.argv.slice(2))
    const config = loadConfig()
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
