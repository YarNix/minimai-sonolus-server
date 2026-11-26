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
    storage: StorageConfig
    /** The public bucket (R2) files are copied to and redirected to, from the `R2_*` settings; off when unset. */
    bucket?: { s3: S3Config; publicUrl: string }
    /** Postgres (`postgres://...`) or PGlite (`pglite:memory`, `pglite:<dir>`); without it, nothing is kept in a database. */
    databaseUrl?: string
    /** CA certificate file for the database's TLS certificate. */
    databaseCaFile?: string
    /** Submitted plays failing validation: `log` keeps them and logs why (default), `enforce` answers 400. */
    resultValidation: 'log' | 'enforce'
}

/** `STORAGE=disk` (default, under `STORAGE_DIR`), `memory`, or `s3` with the `S3_*` settings. */
const loadStorage = (env: NodeJS.ProcessEnv): StorageConfig => {
    switch (env.STORAGE ?? 'disk') {
        case 'memory':
            return { kind: 'memory' }
        case 's3':
            return {
                kind: 's3',
                ensureBucket: env.S3_ENSURE_BUCKET === '1',
                s3: {
                    endpoint: required(env, 'S3_ENDPOINT'),
                    region: env.S3_REGION ?? 'us-east-1',
                    accessKeyId: required(env, 'S3_ACCESS_KEY_ID'),
                    secretAccessKey: required(env, 'S3_SECRET_ACCESS_KEY'),
                    bucket: required(env, 'S3_BUCKET'),
                },
            }
        default:
            return { kind: 'disk', dir: resolve(env.STORAGE_DIR ?? './data/store') }
    }
}

const BUCKET_SETTINGS = ['R2_ENDPOINT', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET', 'R2_PUBLIC_URL'] as const

/** `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` and `R2_PUBLIC_URL`: all of them, or none. */
const loadBucket = (env: NodeJS.ProcessEnv): Config['bucket'] => {
    const missing = BUCKET_SETTINGS.filter((name) => !env[name])
    if (missing.length === BUCKET_SETTINGS.length) return undefined
    if (missing.length > 0) throw new Error(`the bucket needs ${missing.join(', ')} too`)
    return {
        s3: {
            endpoint: env.R2_ENDPOINT!,
            region: env.R2_REGION ?? 'auto',
            accessKeyId: env.R2_ACCESS_KEY_ID!,
            secretAccessKey: env.R2_SECRET_ACCESS_KEY!,
            bucket: env.R2_BUCKET!,
        },
        publicUrl: base(env.R2_PUBLIC_URL!)!,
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
        bucket: loadBucket(env),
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

/** The public bucket, when the `R2_*` settings are given. */
export const createBucket = (config: Config): Bucket | undefined => config.bucket && { store: new S3Store(config.bucket.s3), publicUrl: config.bucket.publicUrl }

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
