import { resolve } from 'node:path'

import { HttpDriveSource, FixtureDriveSource, type DriveSource, type DriveTree } from './drive/source.js'
import { ApiDriveSource } from './drive/api.js'
import { ResilientDriveSource } from './drive/resilient.js'
import { DiskStore } from './storage/diskStore.js'
import type { Bucket } from './files/publish.js'
import { MemoryStore } from './storage/memoryStore.js'
import type { ObjectStore } from './storage/objectStore.js'
import { type S3Config, S3Store } from './storage/s3Store.js'

export type StorageConfig =
    | { kind: 'disk'; dir: string }
    | { kind: 'memory' }
    | { kind: 's3'; s3: S3Config; ensureBucket: boolean }

export type Config = {
    address: string
    port: number
    /** The interface to listen on, such as 127.0.0.1; all of them when unset. */
    host?: string
    /** The ffmpeg executable, for re-encoding tracks and cutting previews. */
    ffmpeg: string
    engineName: string
    packDir: string
    catalogPath: string
    songsJson: string
    zetarakuJson: string
    aliasesTsv: string
    devSongs: string
    drive: string
    /** The Drive folder songs.json is built from: one subfolder per game version, song folders in each. */
    driveRoot?: string
    /** Bearer token for the /admin HTTP routes; without it they are off. */
    adminToken?: string
    /** Sonolus user ids (64 hex) that see the admin post in the app. */
    adminUserIds: string[]
    /** Weekly maintenance, such as `sun 04:00` (UTC); off when unset. */
    maintenanceSchedule?: string
    /** Maintenance ingests every song (`all`) or only dev-songs.txt (`dev`). */
    maintenanceScope: 'all' | 'dev'
    /** Drive API key for ApiDriveSource; the server then fetches files through the API. */
    googleApiKey?: string
    /** Cover hosts used until our cover is built; an empty variable turns one off. */
    coverCdns: { zetaraku?: string }
    /** The working store: where files are built and kept (Drive downloads, level data). Private to the server. */
    storage: StorageConfig
    /**
     * The public bucket players download from (R2, or any S3 API behind a public address): copies of what the working
     * store builds, from the `PUBLIC_BUCKET_*` settings; off when unset. It holds only files players may download.
     */
    publicBucket?: { s3: S3Config; publicUrl: string }
    /** Postgres (`postgres://...`) or PGlite (`pglite:memory`, `pglite:<dir>`); without it, nothing is kept in a database. */
    databaseUrl?: string
    /** CA certificate file for the database's TLS certificate. */
    databaseCaFile?: string
    /** Submitted plays failing validation: `log` keeps them and logs why (default), `enforce` answers 400. */
    resultValidation: 'log' | 'enforce'
}

/**
 * The working store: `STORAGE=disk` (default, under `STORAGE_DIR`), `memory`, or `s3` with the `STORAGE_S3_*` settings.
 * Never a public bucket: it holds the Drive originals.
 */
const loadStorage = (env: NodeJS.ProcessEnv): StorageConfig => {
    switch (env.STORAGE ?? 'disk') {
        case 'memory':
            return { kind: 'memory' }
        case 's3':
            return {
                kind: 's3',
                ensureBucket: env.STORAGE_S3_ENSURE_BUCKET === '1',
                s3: {
                    endpoint: required(env, 'STORAGE_S3_ENDPOINT'),
                    region: env.STORAGE_S3_REGION ?? 'us-east-1',
                    accessKeyId: required(env, 'STORAGE_S3_ACCESS_KEY_ID'),
                    secretAccessKey: required(env, 'STORAGE_S3_SECRET_ACCESS_KEY'),
                    bucket: required(env, 'STORAGE_S3_BUCKET'),
                },
            }
        default:
            return { kind: 'disk', dir: resolve(env.STORAGE_DIR ?? './data/store') }
    }
}

const PUBLIC_BUCKET_SETTINGS = [
    'PUBLIC_BUCKET_ENDPOINT',
    'PUBLIC_BUCKET_ACCESS_KEY_ID',
    'PUBLIC_BUCKET_SECRET_ACCESS_KEY',
    'PUBLIC_BUCKET_NAME',
    'PUBLIC_BUCKET_URL',
] as const

/** The public bucket: all of `PUBLIC_BUCKET_SETTINGS`, or none (`PUBLIC_BUCKET_REGION` is optional). */
const loadPublicBucket = (env: NodeJS.ProcessEnv): Config['publicBucket'] => {
    const missing = PUBLIC_BUCKET_SETTINGS.filter((name) => !env[name])
    if (missing.length === PUBLIC_BUCKET_SETTINGS.length) return undefined
    if (missing.length > 0) throw new Error(`the public bucket needs ${missing.join(', ')} too`)
    return {
        s3: {
            endpoint: env.PUBLIC_BUCKET_ENDPOINT!,
            region: env.PUBLIC_BUCKET_REGION ?? 'auto',
            accessKeyId: env.PUBLIC_BUCKET_ACCESS_KEY_ID!,
            secretAccessKey: env.PUBLIC_BUCKET_SECRET_ACCESS_KEY!,
            bucket: env.PUBLIC_BUCKET_NAME!,
        },
        publicUrl: base(env.PUBLIC_BUCKET_URL!)!,
    }
}

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): Config => {
    return {
        address: env.ADDRESS ?? 'http://localhost:3000',
        port: Number(env.PORT ?? 3000),
        host: env.HOST || undefined,
        ffmpeg: env.FFMPEG ?? 'ffmpeg',
        engineName: env.ENGINE_NAME ?? 'minimai',
        packDir: resolve(env.PACK_DIR ?? './data/pack'),
        catalogPath: resolve(env.CATALOG_PATH ?? './data/catalog.json'),
        songsJson: resolve(env.SONGS_JSON ?? './data/songs.json'),
        zetarakuJson: resolve(env.ZETARAKU_JSON ?? './data/zetaraku.json'),
        aliasesTsv: resolve(env.ALIASES_TSV ?? './data/aliases.tsv'),
        devSongs: resolve(env.DEV_SONGS ?? './fixtures/dev-songs.txt'),
        drive: env.DRIVE ?? 'auto',
        driveRoot: env.DRIVE_ROOT || undefined,
        adminToken: env.ADMIN_TOKEN || undefined,
        adminUserIds: (env.ADMIN_USER_IDS ?? '').split(',').map((id) => id.trim().toLowerCase()).filter(Boolean),
        maintenanceSchedule: env.MAINTENANCE_SCHEDULE || undefined,
        maintenanceScope: env.MAINTENANCE_SCOPE === 'dev' ? 'dev' : 'all',
        googleApiKey: env.GOOGLE_API_KEY || undefined,
        coverCdns: {
            zetaraku: base(env.ZETARAKU_COVER_CDN ?? 'https://dp4p6x0xfi5o9.cloudfront.net/maimai/img/cover'),
        },
        storage: loadStorage(env),
        publicBucket: loadPublicBucket(env),
        databaseUrl: env.DATABASE_URL || undefined,
        databaseCaFile: env.DATABASE_CA_FILE || undefined,
        resultValidation: env.RESULT_VALIDATION === 'enforce' ? 'enforce' : 'log',
    }
}

const base = (url: string) => url.replace(/\/+$/, '') || undefined

const required = (env: NodeJS.ProcessEnv, name: string) => {
    const value = env[name]
    if (!value) throw new Error(`${name} is required`)
    return value
}

export const createStore = async (config: Config): Promise<ObjectStore> => {
    const { storage } = config
    if (storage.kind === 'memory') return new MemoryStore()
    if (storage.kind === 'disk') return new DiskStore(storage.dir)
    const store = new S3Store(storage.s3)
    if (storage.ensureBucket) await store.ensureBucket()
    return store
}

/** The public bucket, when the `PUBLIC_BUCKET_*` settings are given. */
export const createPublicBucket = (config: Config): Bucket | undefined =>
    config.publicBucket && { store: new S3Store(config.publicBucket.s3), publicUrl: config.publicBucket.publicUrl }

/**
 * `DRIVE=fixture:<dir>` reads folders from disk. Otherwise real Drive: through the Drive API when
 * `GOOGLE_API_KEY` is set (ingest then lists every song folder in about 50 requests), else by reading
 * Drive's public pages. `DRIVE=http` reads the pages even with a key.
 */
export const createDrive = (config: Config): DriveSource & DriveTree => {
    if (config.drive.startsWith('fixture:')) return new FixtureDriveSource(resolve(config.drive.slice('fixture:'.length)))
    if (config.drive === 'api' && !config.googleApiKey) throw new Error('DRIVE=api needs GOOGLE_API_KEY')
    const api = config.googleApiKey && config.drive !== 'http'
    return new ResilientDriveSource(api ? new ApiDriveSource(config.googleApiKey!, undefined, undefined, new HttpDriveSource()) : new HttpDriveSource())
}
