import type { Config } from '../config.js'
import { type Database, openDatabase } from './database.js'
import { migrate } from './migrations.js'

/** The database `database.url` names, migrated; undefined when it is unset. */
export const openConfiguredDatabase = async (config: Pick<Config, 'databaseUrl' | 'databaseCaFile'>): Promise<Database | undefined> => {
    if (!config.databaseUrl) return undefined
    const db = await openDatabase(config.databaseUrl, { caFile: config.databaseCaFile })
    await migrate(db)
    return db
}
