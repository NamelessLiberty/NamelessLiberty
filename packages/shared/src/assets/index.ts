import { S3Client } from "bun"
import { Elysia, inAotBuild, t } from "elysia"
import type { Logger } from "@logtape/logtape"
import { authGuardPlugin } from "../auth-core/index.ts"

const AssetErrorResponse = t.Object({
    error: t.String({ minLength: 1, maxLength: 500 }),
})

const DEFAULT_MAX_ASSET_BYTES = 10 * 1024 * 1024

export interface AssetsS3Config {
    url?: string
    region?: string
    accessKey?: string
    secretKey?: string
    bucket?: string
}

export interface CreateAssetsOptions<AppId extends string = string> {
    /** App identifier used for route prefix (`/<appId>/assets`) and default bucket (`<appId>-assets`). */
    appId: AppId
    /** RustFS / S3 connection settings. When omitted or incomplete, routes respond `503`. */
    s3: AssetsS3Config
    /** Public path prefix prepended to returned asset URLs. Default: `"/elysia"`. */
    publicPrefix?: string
    /** Max upload size in bytes for `POST /<appId>/assets`. Default: 10 MiB. */
    maxBytes?: number
    /** Cache-Control header returned on `GET /<appId>/assets/:key`. */
    cacheControl?: string
    /** Optional LogTape logger. */
    logger?: Logger
}

export function isSafeAssetKey(key: string): boolean {
    return (
        key.length > 0 &&
        key.length <= 256 &&
        !key.includes("/") &&
        !key.includes("\\") &&
        !key.includes("..") &&
        !key.includes("\0")
    )
}

export function getAssetFileExtension(file: File): string {
    const fromName = file.name.split(".").pop()?.toLowerCase()
    if (fromName && /^[a-z0-9]{1,8}$/.test(fromName)) return fromName
    const fromType = file.type.split("/")[1]?.split("+")[0]?.toLowerCase()
    return fromType || "bin"
}

export function createAssets<const AppId extends string>(options: CreateAssetsOptions<AppId>) {
    const appId = options.appId.trim().toLowerCase() as Lowercase<AppId>
    const bucket = options.s3.bucket?.trim() || `${appId}-assets`
    const region = options.s3.region?.trim() || "us-east-1"
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_ASSET_BYTES
    const rawPrefix = options.publicPrefix ?? "/elysia"
    let prefixEnd = rawPrefix.length
    while (prefixEnd > 0 && rawPrefix.charCodeAt(prefixEnd - 1) === 47) prefixEnd--
    const publicPrefix = prefixEnd === rawPrefix.length ? rawPrefix : rawPrefix.slice(0, prefixEnd)
    const routePrefix = `/${appId}/assets` as `/${Lowercase<AppId>}/assets`
    const assetMarker = `${routePrefix}/`
    const cacheControl = options.cacheControl ?? "public, max-age=31536000, immutable"

    let cachedClient: S3Client | null | undefined

    const getClient = (): S3Client | null => {
        if (inAotBuild()) return null
        if (cachedClient !== undefined) return cachedClient
        const { url, accessKey, secretKey } = options.s3
        if (!url || !accessKey || !secretKey) {
            cachedClient = null
            return null
        }
        cachedClient = new S3Client({
            accessKeyId: accessKey,
            secretAccessKey: secretKey,
            region,
            endpoint: url,
            bucket,
            virtualHostedStyle: false,
        })
        return cachedClient
    }

    const urlFor = (key: string): string => `${publicPrefix}${assetMarker}${encodeURIComponent(key)}`

    const upload = async (file: File, key: string): Promise<{ key: string; url: string }> => {
        const s3 = getClient()
        if (!s3) {
            throw new Error("Asset storage (RustFS/S3) is not configured")
        }
        if (!isSafeAssetKey(key)) {
            throw new Error("Invalid asset key")
        }
        await s3.write(key, file, { type: file.type || "application/octet-stream" })
        return { key, url: urlFor(key) }
    }

    const remove = async (key: string): Promise<boolean> => {
        const s3 = getClient()
        if (!s3 || !isSafeAssetKey(key)) return false
        try {
            await s3.delete(key)
            return true
        } catch (err) {
            options.logger?.warn("Failed to delete asset {key}: {err}", { key, err })
            return false
        }
    }

    const deleteByUrl = async (url: string | null | undefined): Promise<boolean> => {
        if (!url) return false
        const idx = url.indexOf(assetMarker)
        if (idx === -1) return false
        try {
            const key = decodeURIComponent(url.slice(idx + assetMarker.length))
            return await remove(key)
        } catch (err) {
            options.logger?.warn("Failed to parse asset URL {url}: {err}", { url, err })
            return false
        }
    }

    const assetsModels = {
        "Common.Error": AssetErrorResponse,
        "Assets.ByKey.Params": t.Object({
            key: t.String({ minLength: 1, maxLength: 256 }),
        }),
        "Assets.Post.Body": t.Object({
            file: t.File({ maxSize: maxBytes }),
            prefix: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        }),
        "Assets.Post.Response": t.Object({
            key: t.String({ minLength: 1, maxLength: 256 }),
            url: t.String({ minLength: 1, maxLength: 2048 }),
        }),
    }

    const plugin = new Elysia({
        name: `assets-${appId}`,
        prefix: routePrefix,
    })
        .use(authGuardPlugin)
        .model(assetsModels)
        .get(
            "/:key",
            {
                public: true,
                params: "Assets.ByKey.Params",
                response: {
                    400: "Common.Error",
                    404: "Common.Error",
                    503: "Common.Error",
                },
                detail: { summary: `Fetch a stored ${appId} asset from RustFS`, tags: ["Assets"] },
            },
            async ({ params, status }) => {
                const s3 = getClient()
                if (!s3) {
                    return status(503, { error: "Asset storage (RustFS/S3) is not configured" })
                }
                try {
                    const key = decodeURIComponent(params.key)
                    if (!isSafeAssetKey(key)) {
                        return status(400, { error: "Invalid asset key" })
                    }
                    const file = s3.file(key)
                    if (!(await file.exists())) {
                        return status(404, { error: "Asset not found" })
                    }
                    const stat = await file.stat()
                    return new Response(file.stream(), {
                        headers: {
                            "content-type": stat.type || "application/octet-stream",
                            "cache-control": cacheControl,
                        },
                    })
                } catch {
                    return status(404, { error: "Asset not found" })
                }
            },
        )
        .post(
            "/",
            {
                auth: true,
                body: "Assets.Post.Body",
                response: {
                    201: "Assets.Post.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    422: "Common.Error",
                    503: "Common.Error",
                },
                detail: { summary: `Upload an asset to ${appId} RustFS storage`, tags: ["Assets"] },
            },
            async ({ body, status }) => {
                const s3 = getClient()
                if (!s3) {
                    return status(503, { error: "Asset storage (RustFS/S3) is not configured" })
                }
                const safePrefix = body.prefix
                    ?.trim()
                    .replace(/[^a-zA-Z0-9_-]/g, "")
                    .slice(0, 64)
                const ext = getAssetFileExtension(body.file)
                const baseName = `${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`
                const key = safePrefix ? `${safePrefix}-${baseName}` : baseName
                try {
                    const uploaded = await upload(body.file, key)
                    return status(201, uploaded)
                } catch (err) {
                    options.logger?.error("RustFS upload error: {err}", { err })
                    return status(400, {
                        error: err instanceof Error ? err.message : "Failed to upload asset",
                    })
                }
            },
        )

    return {
        appId,
        bucket,
        routePrefix,
        getClient,
        urlFor,
        upload,
        delete: remove,
        deleteByUrl,
        plugin,
    }
}

export type AssetsController = ReturnType<typeof createAssets>
