import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, it } from 'node:test'

import { DEFAULT_ENGINE, loadConfig } from '../src/config.js'

const example = JSON.parse(readFileSync('config.example.json', 'utf8')) as unknown

describe('config.json', () => {
    it('defaults everything it leaves out', () => {
        const config = loadConfig({})
        assert.equal(config.address, 'http://localhost:3000')
        assert.equal(config.port, 3000)
        assert.deepEqual(config.engine, DEFAULT_ENGINE)
        assert.deepEqual(config.share, { mode: 'spa', publicPath: resolve('./data/web') })
        assert.deepEqual(config.storage, { kind: 'disk', dir: resolve('./data/store') })
        assert.equal(config.databaseUrl, undefined)
    })
    it('takes config.example.json, its empty strings as unset', () => {
        const config = loadConfig(example)
        assert.equal(config.adminToken, undefined)
        assert.equal(config.googleApiKey, undefined)
        assert.equal(config.databaseUrl, undefined)
    })
    it('takes fixtures/config.json', () => {
        assert.equal(loadConfig(JSON.parse(readFileSync('fixtures/config.json', 'utf8'))).drive, 'fixture:./fixtures/drive')
    })
    it('redirects to open.sonolus.com', () => {
        assert.deepEqual(loadConfig({ sonolusShare: { mode: 'redirect', root: 'example.com' } }).share, { mode: 'redirect', root: 'example.com' })
    })
    it('takes an S3 working store, us-east-1 by default', () => {
        const { storage } = loadConfig({ storage: { kind: 's3', endpoint: 'http://localhost:9000', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'c' } })
        assert.deepEqual(storage, { kind: 's3', ensureBucket: false, s3: { endpoint: 'http://localhost:9000', region: 'us-east-1', accessKeyId: 'a', secretAccessKey: 'b', bucket: 'c' } })
    })
    it('names every wrong key', () => {
        assert.throws(
            () => loadConfig({ port: '3000', adress: 'x', sonolusShare: { mode: 'spa' }, admin: { maintenanceScope: 'some' } }),
            (error: Error) => ['/port must be number', '/adress is not a setting', '/sonolusShare must have required properties publicPath', '/admin/maintenanceScope is not one of its values'].every((part) => error.message.includes(part)),
        )
    })
})
