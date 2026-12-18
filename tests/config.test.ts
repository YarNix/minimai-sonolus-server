import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describe, it } from 'node:test'

import { DEFAULT_ENGINE, createDrive, loadConfig } from '../src/config.js'

const example = JSON.parse(readFileSync('config.example.json', 'utf8')) as unknown

describe('config.json', () => {
    it('is what messages and comments name, never the environment variables it replaced', () => {
        const OLD =
            /\b(DATABASE_URL|DATABASE_CA_FILE|RESULT_VALIDATION|ADMIN_TOKEN|ADMIN_USER_IDS|MAINTENANCE_SCHEDULE|PUBLIC_BUCKET_\w*|GOOGLE_API_KEY|DRIVE_ROOT)\b/
        const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))
        const found = files.flatMap((f) =>
            readFileSync(join('src', f), 'utf8')
                .split('\n')
                .flatMap((line, i) => (OLD.test(line) ? [`src/${f.replaceAll('\\', '/')}:${i + 1}`] : [])),
        )
        assert.deepEqual(found, [])
    })
    it('defaults everything it leaves out', () => {
        const config = loadConfig({})
        assert.equal(config.address, 'http://localhost:3000')
        assert.equal(config.port, 3000)
        assert.deepEqual(config.engine, DEFAULT_ENGINE)
        assert.deepEqual(config.share, { mode: 'spa', publicPath: resolve('./data/web') })
        assert.deepEqual(config.storage, { kind: 'disk', dir: resolve('./data/store') })
        assert.equal(config.databaseUrl, undefined)
        // Ingest's inputs are the server's own data, never the test fixtures.
        for (const path of [config.songsJson, config.zetarakuJson, config.aliasesTsv, config.devSongs])
            assert.ok(path.startsWith(resolve('data')), path)
    })
    it('takes config.example.json, its empty strings as unset', () => {
        const config = loadConfig(example)
        assert.equal(config.adminToken, undefined)
        assert.equal(config.googleApiKey, undefined)
        assert.equal(config.databaseUrl, undefined)
        assert.equal(config.cleanupSchedule, undefined, 'no cleanup schedule unless one is set')
        assert.equal(loadConfig({ admin: { cleanupSchedule: '03:00' } }).cleanupSchedule, '03:00')
    })
    it('takes fixtures/config.json, which writes nothing outside fixtures/', () => {
        const config = loadConfig(JSON.parse(readFileSync('fixtures/config.json', 'utf8')))
        assert.equal(config.drive, 'folder:./fixtures/drive')
        assert.notEqual(config.port, loadConfig({}).port, 'beside a server on the default port')
        const fixtures = resolve('fixtures')
        assert.ok(config.storage.kind === 'disk')
        for (const path of [config.catalogPath, config.storage.dir, config.packDir]) assert.ok(path.startsWith(fixtures), path)
    })
    it('reads songs from a local folder, that folder itself by default', async () => {
        for (const source of ['folder:./fixtures/drive', 'fixture:./fixtures/drive']) {
            const config = loadConfig({ drive: { source } })
            assert.equal(config.driveRoot, '', source)
            assert.ok(
                (await createDrive(config).listSubfolders(config.driveRoot)).some((f) => f.name === 'f-plain'),
                source,
            )
        }
        assert.equal(loadConfig({ drive: { source: 'folder:./fixtures', root: 'drive' } }).driveRoot, 'drive')
        assert.equal(loadConfig({}).driveRoot, undefined, 'Drive has no default folder')
    })
    it('redirects to open.sonolus.com', () => {
        assert.deepEqual(loadConfig({ sonolusShare: { mode: 'redirect', root: 'example.com' } }).share, {
            mode: 'redirect',
            root: 'example.com',
        })
    })
    it('takes an S3 working store, us-east-1 by default', () => {
        const { storage } = loadConfig({
            storage: { kind: 's3', endpoint: 'http://localhost:9000', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'c' },
        })
        assert.deepEqual(storage, {
            kind: 's3',
            ensureBucket: false,
            s3: { endpoint: 'http://localhost:9000', region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'c' },
        })
    })
    it('names every wrong key', () => {
        assert.throws(
            () => loadConfig({ port: '3000', adress: 'x', sonolusShare: { mode: 'spa' }, admin: { maintenanceScope: 'some' } }),
            (error: Error) =>
                [
                    '/port must be number',
                    '/adress is not a setting',
                    '/sonolusShare must have required properties publicPath',
                    '/admin/maintenanceScope is not one of its values',
                ].every((part) => error.message.includes(part)),
        )
    })
})
