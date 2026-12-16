import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { type Static, Type } from 'typebox'
import { Value } from 'typebox/value'

import { HttpDriveSource, FolderDriveSource, type DriveSource, type DriveTree } from './drive/source.js'
import { ApiDriveSource } from './drive/api.js'
import { ResilientDriveSource } from './drive/resilient.js'
import { DiskStore } from './storage/diskStore.js'
import type { Bucket } from './files/publish.js'
import { MemoryStore } from './storage/memoryStore.js'
import type { ObjectStore } from './storage/objectStore.js'
import { type S3Config, S3Store } from './storage/s3Store.js'

export type StorageConfig = { kind: 'disk'; dir: string } | { kind: 'memory' } | { kind: 's3'; s3: S3Config; ensureBucket: boolean }

/** The engine's default skin, background, effect and particle: item names from the packs. */
export type EngineDefaults = { skin: string; background: string; effect: string; particle: string }

export const DEFAULT_ENGINE: EngineDefaults = {
    skin: 'minimai-flat',
    background: 'black',
    effect: 'minimai-flat',
    particle: 'minimai-flat',
}

/** What browsers get at `/`: our build of sonolus-server-web, or a redirect to open.sonolus.com. */
export type ShareConfig = { mode: 'spa'; publicPath: string } | { mode: 'redirect'; root: string }

export type Config = {
    address: string
    port: number
    /** The interface to listen on, such as 127.0.0.1; all of them when unset. */
    host?: string
    /** The ffmpeg executable, for re-encoding tracks and cutting previews. */
    ffmpeg: string
    packDir: string
    engine: EngineDefaults
    share: ShareConfig
    /** The web UI's title and description, for `npm run web:build`. */
    web: { title: string; description: string }
    catalogPath: string
    songsJson: string
    zetarakuJson: string
    aliasesTsv: string
    devSongs: string
    drive: string
    /** The folder songs.json is built from, one subfolder per game version and song folders in each: a Drive folder's id, or a path in a local folder (`''`, the default there, is the folder itself). */
    driveRoot?: string
    /** Bearer token for the /admin HTTP routes; without it they are off. */
    adminToken?: string
    /** Sonolus user ids (64 hex) that see the admin post in the app. */
    adminUserIds: string[]
    /** Maintenance, weekly (`sun 04:00`) or daily (`04:00`), in UTC; off when unset. */
    maintenanceSchedule?: string
    /** Cleanup, in the same form; unset, it runs only a minute after each start. */
    cleanupSchedule?: string
    /** Maintenance ingests every song (`all`) or only dev-songs.txt (`dev`). */
    maintenanceScope: 'all' | 'dev'
    /** Drive API key for ApiDriveSource; the server then fetches files through the API. */
    googleApiKey?: string
    /** Cover hosts used until our cover is built; an empty one is off. */
    coverCdns: { zetaraku?: string }
    /** The working store: where files are built and kept (Drive downloads, level data). Private to the server. */
    storage: StorageConfig
    /** The public bucket players download from (R2, or any S3 API behind a public address); off when unset. */
    publicBucket?: { s3: S3Config; publicUrl: string }
    /** Postgres (`postgres://...`) or PGlite (`pglite:memory`, `pglite:<dir>`); without it, nothing is kept in a database. */
    databaseUrl?: string
    /** CA certificate file for the database's TLS certificate. */
    databaseCaFile?: string
    /** Submitted plays failing validation: `log` keeps them and logs why (default), `enforce` answers 400. */
    resultValidation: 'log' | 'enforce'
    /** What the status post measures the database and the public bucket against (a Warning over 80%). */
    limits: { databaseBytes: number; bucketBytes: number }
}

const Opt = Type.Optional
const strict = { additionalProperties: false } as const
const s3Keys = {
    endpoint: Type.String(),
    region: Opt(Type.String()),
    accessKeyId: Type.String(),
    secretAccessKey: Type.String(),
    bucket: Type.String(),
}

/** config.json. Every key is optional: README.md lists the defaults. */
export const configSchema = Type.Object(
    {
        address: Opt(Type.String()),
        port: Opt(Type.Number()),
        host: Opt(Type.String()),
        ffmpeg: Opt(Type.String()),
        sonolus: Opt(
            Type.Object(
                {
                    packPath: Opt(Type.String()),
                    engine: Opt(
                        Type.Object(
                            { skin: Type.String(), background: Type.String(), effect: Type.String(), particle: Type.String() },
                            strict,
                        ),
                    ),
                },
                strict,
            ),
        ),
        sonolusShare: Opt(
            Type.Union([
                Type.Object({ mode: Type.Literal('spa'), publicPath: Type.String() }, strict),
                Type.Object({ mode: Type.Literal('redirect'), root: Type.String() }, strict),
            ]),
        ),
        web: Opt(Type.Object({ title: Opt(Type.String()), description: Opt(Type.String()) }, strict)),
        data: Opt(
            Type.Object(
                {
                    catalog: Opt(Type.String()),
                    songs: Opt(Type.String()),
                    zetaraku: Opt(Type.String()),
                    aliases: Opt(Type.String()),
                    devSongs: Opt(Type.String()),
                },
                strict,
            ),
        ),
        drive: Opt(Type.Object({ source: Opt(Type.String()), root: Opt(Type.String()), googleApiKey: Opt(Type.String()) }, strict)),
        admin: Opt(
            Type.Object(
                {
                    token: Opt(Type.String()),
                    userIds: Opt(Type.Array(Type.String())),
                    maintenanceSchedule: Opt(Type.String()),
                    cleanupSchedule: Opt(Type.String()),
                    maintenanceScope: Opt(Type.Union([Type.Literal('all'), Type.Literal('dev')])),
                },
                strict,
            ),
        ),
        coverCdns: Opt(Type.Object({ zetaraku: Opt(Type.String()) }, strict)),
        storage: Opt(
            Type.Union([
                Type.Object({ kind: Type.Literal('disk'), dir: Opt(Type.String()) }, strict),
                Type.Object({ kind: Type.Literal('memory') }, strict),
                Type.Object({ kind: Type.Literal('s3'), ...s3Keys, ensureBucket: Opt(Type.Boolean()) }, strict),
            ]),
        ),
        publicBucket: Opt(Type.Object({ ...s3Keys, publicUrl: Type.String() }, strict)),
        database: Opt(Type.Object({ url: Opt(Type.String()), caFile: Opt(Type.String()) }, strict)),
        resultValidation: Opt(Type.Union([Type.Literal('log'), Type.Literal('enforce')])),
        limits: Opt(
            Type.Object(
                { databaseMb: Opt(Type.Number({ exclusiveMinimum: 0 })), bucketGb: Opt(Type.Number({ exclusiveMinimum: 0 })) },
                strict,
            ),
        ),
    },
    strict,
)
export type ConfigFile = Static<typeof configSchema>

/** config.json, or the file `CONFIG` names (fixtures/config.json runs on the fixtures). */
export const CONFIG_PATH = process.env.CONFIG || './config.json'

const readConfigFile = (path = CONFIG_PATH): unknown => {
    let text: string
    try {
        text = readFileSync(path, 'utf8')
    } catch (error) {
        throw new Error(`${path} not found: copy config.example.json to config.json and fill it in`, { cause: error })
    }
    return JSON.parse(text)
}

/** Checks config.json against the schema, naming every key that is wrong. */
export const parseConfigFile = (raw: unknown): ConfigFile => {
    if (Value.Check(configSchema, raw)) return raw
    const errors = [...Value.Errors(configSchema, raw)].map((error) => error as unknown as { instancePath: string; message: string })
    const parent = (path: string) => path.slice(0, path.lastIndexOf('/'))
    const problems = new Set<string>()
    for (const { instancePath: path, message } of errors) {
        // A union reports every branch it tried. A wrong literal (maintenanceScope: "some") fails them all; a branch
        // missing keys (sonolusShare) already says what is wrong without its other branches' literals.
        if (message === 'must match a schema in anyOf' || message === 'must not have additional properties') continue
        if (message === 'must be equal to constant') {
            const others = errors.some(
                (e) =>
                    e.message !== 'must be equal to constant' &&
                    e.message !== 'must match a schema in anyOf' &&
                    e.instancePath === parent(path),
            )
            if (!others) problems.add(`${path} is not one of its values`)
            continue
        }
        problems.add(message === 'schema is false' ? `${path} is not a setting` : `${path || '/'} ${message}`)
    }
    throw new Error(`${CONFIG_PATH}:\n${[...problems].map((p) => `  ${p}`).join('\n')}`)
}

/** An empty string is unset, so config.example.json can list every key. */
const set = (value: string | undefined) => value || undefined

/** The settings, from config.json (or `file`, already read), with defaults for what it leaves out. */
export const loadConfig = (file: unknown = readConfigFile()): Config => {
    const c = parseConfigFile(file)
    const storage = c.storage ?? { kind: 'disk' }
    const share = c.sonolusShare ?? { mode: 'spa', publicPath: './data/web' }
    return {
        address: base(c.address || 'http://localhost:3000')!,
        port: c.port ?? 3000,
        host: set(c.host),
        ffmpeg: c.ffmpeg || 'ffmpeg',
        packDir: resolve(c.sonolus?.packPath || './data/pack'),
        engine: c.sonolus?.engine ?? DEFAULT_ENGINE,
        share: share.mode === 'redirect' ? share : { mode: 'spa', publicPath: resolve(share.publicPath) },
        web: { title: c.web?.title || 'Minimai Servers', description: c.web?.description || 'Play maimai charts in Sonolus!' },
        catalogPath: resolve(c.data?.catalog || './data/catalog.json'),
        songsJson: resolve(c.data?.songs || './data/songs.json'),
        zetarakuJson: resolve(c.data?.zetaraku || './data/zetaraku.json'),
        aliasesTsv: resolve(c.data?.aliases || './data/aliases.tsv'),
        devSongs: resolve(c.data?.devSongs || './fixtures/dev-songs.txt'),
        drive: c.drive?.source || 'auto',
        driveRoot: set(c.drive?.root) ?? (folderOf(c.drive?.source || '') !== undefined ? '' : undefined),
        adminToken: set(c.admin?.token),
        adminUserIds: (c.admin?.userIds ?? []).map((id) => id.trim().toLowerCase()).filter(Boolean),
        maintenanceSchedule: set(c.admin?.maintenanceSchedule),
        cleanupSchedule: set(c.admin?.cleanupSchedule),
        maintenanceScope: c.admin?.maintenanceScope ?? 'all',
        googleApiKey: set(c.drive?.googleApiKey),
        coverCdns: { zetaraku: base(c.coverCdns?.zetaraku ?? 'https://dp4p6x0xfi5o9.cloudfront.net/maimai/img/cover') },
        storage:
            storage.kind === 's3'
                ? { kind: 's3', ensureBucket: storage.ensureBucket ?? false, s3: s3Of(storage, 'us-east-1') }
                : storage.kind === 'memory'
                  ? { kind: 'memory' }
                  : { kind: 'disk', dir: resolve(storage.dir || './data/store') },
        publicBucket: publicBucketOf(c.publicBucket),
        databaseUrl: set(c.database?.url),
        databaseCaFile: set(c.database?.caFile),
        resultValidation: c.resultValidation ?? 'log',
        // Supabase Free's 500 MB and R2's free 10 GB.
        limits: { databaseBytes: (c.limits?.databaseMb ?? 500) * 1024 ** 2, bucketBytes: (c.limits?.bucketGb ?? 10) * 1024 ** 3 },
    }
}

const s3Of = (s: Omit<S3Config, 'region'> & { region?: string }, region: string): S3Config => ({
    endpoint: s.endpoint,
    region: s.region || region,
    accessKeyId: s.accessKeyId,
    secretAccessKey: s.secretAccessKey,
    bucket: s.bucket,
})

/** Off when every value is empty (as in config.example.json); otherwise every key but `region` is needed. */
const publicBucketOf = (b: ConfigFile['publicBucket']): Config['publicBucket'] => {
    if (!b) return undefined
    const missing = (['endpoint', 'accessKeyId', 'secretAccessKey', 'bucket', 'publicUrl'] as const).filter((key) => !b[key])
    if (missing.length === 5) return undefined
    if (missing.length > 0) throw new Error(`${CONFIG_PATH}: publicBucket needs ${missing.join(', ')} too`)
    return { s3: s3Of(b, 'auto'), publicUrl: base(b.publicUrl)! }
}

const base = (url: string) => url.replace(/\/+$/, '') || undefined

export const createStore = async (config: Config): Promise<ObjectStore> => {
    const { storage } = config
    if (storage.kind === 'memory') return new MemoryStore()
    if (storage.kind === 'disk') return new DiskStore(storage.dir)
    const store = new S3Store(storage.s3)
    if (storage.ensureBucket) await store.ensureBucket()
    return store
}

/** The public bucket, when config.json has one. */
export const createPublicBucket = (config: Config): Bucket | undefined =>
    config.publicBucket && { store: new S3Store(config.publicBucket.s3), publicUrl: config.publicBucket.publicUrl }

/** The folder a `folder:<dir>` source reads (`fixture:<dir>` is the same), or undefined for Drive. */
const folderOf = (source: string) => (/^(folder|fixture):/.exec(source) ? source.slice(source.indexOf(':') + 1) : undefined)

/**
 * `drive.source`: `folder:<dir>` reads the songs from a folder on disk (`fixture:<dir>`, as the tests' config has, is
 * the same). Otherwise real Drive: through the Drive API when
 * `drive.googleApiKey` is set (ingest then lists every song folder in about 50 requests), else by reading
 * Drive's public pages. `http` reads the pages even with a key.
 */
export const createDrive = (config: Config): DriveSource & DriveTree => {
    const folder = folderOf(config.drive)
    if (folder !== undefined) return new FolderDriveSource(resolve(folder))
    if (config.drive === 'api' && !config.googleApiKey) throw new Error('drive.source "api" needs drive.googleApiKey')
    const api = config.googleApiKey && config.drive !== 'http'
    return new ResilientDriveSource(
        api ? new ApiDriveSource(config.googleApiKey!, undefined, undefined, new HttpDriveSource()) : new HttpDriveSource(),
    )
}
