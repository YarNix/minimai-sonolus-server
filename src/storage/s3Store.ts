import {
    CreateBucketCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadBucketCommand,
    HeadObjectCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} from '@aws-sdk/client-s3'
import type { Readable } from 'node:stream'

import type { ObjectStore, PutOptions } from './objectStore.js'

export type S3Config = {
    endpoint: string // a R2 endpoint or local: http://localhost:9000
    region: string // R2: auto   local servers: us-east-1
    accessKeyId: string
    secretAccessKey: string
    bucket: string
}

/** Works against R2, MinIO, RustFS, SeaweedFS and anything else that speaks the S3 API. */
export class S3Store implements ObjectStore {
    private client: S3Client
    private bucket: string
    constructor(cfg: S3Config) {
        this.bucket = cfg.bucket
        this.client = new S3Client({
            endpoint: cfg.endpoint,
            region: cfg.region,
            forcePathStyle: true, // bucket in the path: needed for localhost endpoints
            credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
        })
    }
    /** For local development and tests only: create the bucket when it is missing. */
    async ensureBucket() {
        try {
            await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }))
        } catch {
            await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }))
        }
    }
    async put(key: string, body: Buffer, opts?: PutOptions) {
        await this.client.send(
            new PutObjectCommand({
                Bucket: this.bucket,
                Key: key,
                Body: body,
                ContentType: opts?.contentType,
                CacheControl: opts?.cacheControl,
            }),
        )
    }
    async get(key: string) {
        try {
            const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }))
            return { stream: r.Body as Readable, size: r.ContentLength ?? 0, contentType: r.ContentType, cacheControl: r.CacheControl }
        } catch (e) {
            if (isNotFound(e)) return null
            throw e
        }
    }
    async head(key: string) {
        try {
            const r = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }))
            return { size: r.ContentLength ?? 0 }
        } catch (e) {
            if (isNotFound(e)) return null
            throw e
        }
    }
    async delete(key: string) {
        await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
    }
    async list(prefix: string) {
        const out: string[] = []
        let token: string | undefined
        do {
            const r = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }))
            for (const o of r.Contents ?? []) if (o.Key) out.push(o.Key)
            token = r.IsTruncated ? r.NextContinuationToken : undefined
        } while (token)
        return out.sort()
    }
}

const isNotFound = (e: unknown) => {
    const x = e as { name?: string; $metadata?: { httpStatusCode?: number } }
    return x?.name === 'NoSuchKey' || x?.name === 'NotFound' || x?.$metadata?.httpStatusCode === 404
}
