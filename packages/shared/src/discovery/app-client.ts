import { treaty } from "@elysia/eden"
import type { Logger } from "@logtape/logtape"
import { applySignedPeerHeaders, stripInternalHeaders } from "./auth.ts"
import { generateDiscoveryTypes } from "./codegen.ts"
import {
    isSafeProxyPath,
    normalizeAppId,
    sanitizeHeaderValue,
    validatePeerBaseUrl,
} from "./network.ts"
import type { PeerRegistry } from "./registry.ts"
import type { DiscoveryTransport } from "./transports.ts"
import type {
    AppClient,
    AppClientCallOptions,
    AppClientErrorCode,
    AppClientErrorPayload,
    AppClientFetchInit,
    AppClientFetchResult,
    BroadcastResult,
    OpenApiSyncOptions,
    OpenApiSyncResult,
    PodInstanceRecord,
} from "./types.ts"

const FORWARDED_AUTH_HEADERS = ["cookie", "authorization", "x-api-key", "apikey"] as const
const SYNTHETIC_BASE_URL = "http://peer.internal"
const WAIT_POLL_INTERVAL_MS = 100

export interface CreateAppClientDeps {
    selfAppId: string
    selfInstanceId: string
    secret: string
    registry: PeerRegistry
    transport: DiscoveryTransport
    defaultTimeoutMs: number
    openApiSpecPath: string
    openApiOutputPath?: string
    logger?: Logger
}

function makeErrorResponse(
    status: 502 | 503 | 504,
    code: AppClientErrorCode,
    appId: string,
    message: string,
): Response {
    const payload: AppClientErrorPayload = { code, appId, message }
    return Response.json(payload, { status })
}

function isRetryableBody(body: RequestInit["body"] | null | undefined): boolean {
    if (body === undefined || body === null) return true
    if (typeof body === "string") return true
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return true
    if (body instanceof URLSearchParams || body instanceof FormData || body instanceof Blob) {
        return true
    }
    return false
}

function isTimeoutError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false
    const name = (err as { name?: string }).name
    return name === "TimeoutError" || name === "AbortError"
}

function combineSignals(timeoutMs: number, external?: AbortSignal | null): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    if (!external) return timeoutSignal
    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any([timeoutSignal, external])
    }
    return timeoutSignal
}

async function parseResponseBody<T>(response: Response): Promise<T | null> {
    if (response.status === 204 || response.status === 304) return null
    const contentType = response.headers.get("content-type") ?? ""
    try {
        if (contentType.includes("application/json")) {
            return (await response.json()) as T
        }
        return (await response.text()) as unknown as T
    } catch {
        return null
    }
}

export function createAppClient(deps: CreateAppClientDeps): AppClient {
    const ensureAvailable = async (appIdRaw: string, timeoutMs = 2_000): Promise<boolean> => {
        const appId = normalizeAppId(appIdRaw)
        if (deps.registry.hasAvailablePod(appId)) return true

        const deadline = Date.now() + timeoutMs
        await deps.transport.ensurePeerDiscovery()
        if (deps.registry.hasAvailablePod(appId)) return true

        while (Date.now() < deadline) {
            await Bun.sleep(Math.min(WAIT_POLL_INTERVAL_MS, Math.max(10, deadline - Date.now())))
            if (deps.registry.hasAvailablePod(appId)) return true
        }
        return false
    }

    const executePeerRequest = async (
        appIdRaw: string,
        rawUrlOrPath: string | URL | Request,
        init: RequestInit | undefined,
        callOpts: AppClientCallOptions,
    ): Promise<Response> => {
        const appId = normalizeAppId(appIdRaw)
        const timeoutMs = callOpts.timeoutMs ?? deps.defaultTimeoutMs
        const excludeSelf = appId !== deps.selfAppId

        let firstPod: PodInstanceRecord | null = deps.registry.selectPod(appId, { excludeSelf })
        if (!firstPod && callOpts.waitForDiscovery) {
            await ensureAvailable(appId, callOpts.waitTimeoutMs ?? 2_000)
            firstPod = deps.registry.selectPod(appId, { excludeSelf })
        }

        if (!firstPod) {
            return makeErrorResponse(
                503,
                "APP_UNAVAILABLE",
                appId,
                `App '${appId}' is not currently available`,
            )
        }

        let pathAndQuery: string
        let method = (init?.method ?? "GET").toUpperCase()
        const baseHeaders = new Headers(init?.headers)

        if (rawUrlOrPath instanceof Request) {
            const parsed = new URL(rawUrlOrPath.url)
            pathAndQuery = `${parsed.pathname}${parsed.search}`
            method = (init?.method ?? rawUrlOrPath.method).toUpperCase()
            rawUrlOrPath.headers.forEach((v, k) => {
                if (!baseHeaders.has(k)) baseHeaders.set(k, v)
            })
        } else {
            const str = String(rawUrlOrPath)
            if (str.startsWith("http://") || str.startsWith("https://")) {
                const parsed = new URL(str)
                pathAndQuery = `${parsed.pathname}${parsed.search}`
            } else {
                const normalized = str.startsWith("/") ? str : `/${str}`
                const parsed = new URL(normalized, SYNTHETIC_BASE_URL)
                pathAndQuery = `${parsed.pathname}${parsed.search}`
            }
        }

        const pathnameOnly = pathAndQuery.split("?")[0] ?? "/"
        if (!isSafeProxyPath(pathnameOnly)) {
            return Response.json(
                { code: "APP_UNREACHABLE", appId, message: "Invalid peer request path" },
                { status: 502 },
            )
        }

        // Forward caller auth headers if explicitly requested
        if (callOpts.forwardAuthFrom) {
            for (const key of FORWARDED_AUTH_HEADERS) {
                if (baseHeaders.has(key)) continue
                const val = callOpts.forwardAuthFrom.headers.get(key)
                if (val) baseHeaders.set(key, sanitizeHeaderValue(val))
            }
        }

        if (callOpts.headers) {
            for (const [k, v] of Object.entries(callOpts.headers)) {
                baseHeaders.set(k, sanitizeHeaderValue(v))
            }
        }

        stripInternalHeaders(baseHeaders)

        const retryable = isRetryableBody(init?.body)
        const tried = new Set<string>()
        let currentPod: PodInstanceRecord | null = firstPod
        const maxAttempts = retryable ? 2 : 1
        let lastErrorWasTimeout = false

        for (let attempt = 0; attempt < maxAttempts && currentPod; attempt++) {
            tried.add(currentPod.instanceId)
            const baseUrl = validatePeerBaseUrl(currentPod.internalUrl)
            if (!baseUrl) {
                deps.registry.markPodFailure(appId, currentPod.instanceId)
                currentPod = retryable
                    ? deps.registry.selectPod(appId, { excludeInstanceIds: tried, excludeSelf })
                    : null
                continue
            }

            const targetUrl = `${baseUrl.origin}${baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/+$/, "")}${pathAndQuery}`
            const headers = new Headers(baseHeaders)
            applySignedPeerHeaders(headers, {
                secret: deps.secret,
                method,
                pathAndQuery,
                sourceApp: deps.selfAppId,
                sourceInstance: deps.selfInstanceId,
                mode: "direct",
                hop: 1,
            })

            try {
                const res = await fetch(targetUrl, {
                    ...init,
                    method,
                    headers,
                    signal: combineSignals(timeoutMs, init?.signal),
                })
                deps.registry.markPodSuccess(appId, currentPod.instanceId)
                return res
            } catch (err) {
                deps.registry.markPodFailure(appId, currentPod.instanceId)
                lastErrorWasTimeout = isTimeoutError(err)
                deps.logger?.warning(
                    "appClient call to {appId} ({url}) failed: {error}",
                    { appId, url: targetUrl, error: err instanceof Error ? err.message : String(err) },
                )
                if (lastErrorWasTimeout || init?.signal?.aborted) {
                    break
                }
                currentPod = retryable
                    ? deps.registry.selectPod(appId, { excludeInstanceIds: tried, excludeSelf })
                    : null
            }
        }

        if (lastErrorWasTimeout) {
            return makeErrorResponse(
                504,
                "APP_TIMEOUT",
                appId,
                `Request to app '${appId}' timed out after ${timeoutMs}ms`,
            )
        }

        return makeErrorResponse(
            502,
            "APP_UNREACHABLE",
            appId,
            `App '${appId}' is unreachable`,
        )
    }

    const createClientForApp = (appId: string, options?: AppClientCallOptions) => {
        const callOpts: AppClientCallOptions = options ?? {}
        const rawFetcher = (input: string | Request | URL, init?: RequestInit) =>
            executePeerRequest(appId, input, init, callOpts)
        const fetcher = Object.assign(rawFetcher, {
            preconnect: fetch.preconnect.bind(fetch),
        }) as typeof fetch

        return treaty(SYNTHETIC_BASE_URL, {
            fetcher,
        })
    }

    const appClient = createClientForApp as unknown as AppClient

    appClient.isAvailable = (appId: string) => deps.registry.hasAvailablePod(appId)
    appClient.ensureAvailable = ensureAvailable
    appClient.getApp = (appId: string) => deps.registry.getPublicApp(appId)
    appClient.listApps = () => deps.registry.listPublicApps()

    appClient.fetch = async <T = unknown>(
        appId: string,
        path: string,
        init?: AppClientFetchInit,
    ): Promise<AppClientFetchResult<T>> => {
        const { timeoutMs, waitForDiscovery, waitTimeoutMs, forwardAuthFrom, ...fetchInit } =
            init ?? {}
        const response = await executePeerRequest(appId, path, fetchInit, {
            timeoutMs,
            waitForDiscovery,
            waitTimeoutMs,
            forwardAuthFrom,
        })
        const parsed = await parseResponseBody<T>(response)
        if (response.ok) {
            return {
                available: true,
                ok: true,
                status: response.status,
                data: parsed,
                error: null,
                response,
            }
        }
        const errPayload = parsed as AppClientErrorPayload | null
        const unavailable =
            response.status === 503 && errPayload?.code === "APP_UNAVAILABLE"
        return {
            available: !unavailable,
            ok: false,
            status: response.status,
            data: null,
            error: parsed,
            response,
        }
    }

    appClient.broadcast = async <T = unknown>(
        target: string,
        path: string,
        init?: AppClientFetchInit,
    ): Promise<BroadcastResult<T>[]> => {
        const { timeoutMs, forwardAuthFrom, ...fetchInit } = init ?? {}
        const effectiveTimeout = timeoutMs ?? deps.defaultTimeoutMs
        const pods = deps.registry.getPods(target, { includeSelf: false })
        if (pods.length === 0) return []

        const normalizedPath = path.startsWith("/") ? path : `/${path}`
        const parsed = new URL(normalizedPath, SYNTHETIC_BASE_URL)
        const pathAndQuery = `${parsed.pathname}${parsed.search}`
        const method = (fetchInit.method ?? "GET").toUpperCase()

        return Promise.all(
            pods.map(async (pod): Promise<BroadcastResult<T>> => {
                const baseUrl = validatePeerBaseUrl(pod.internalUrl)
                if (!baseUrl) {
                    return {
                        appId: pod.appId,
                        instanceId: pod.instanceId,
                        internalUrl: pod.internalUrl,
                        ok: false,
                        status: 502,
                        data: null,
                        error: {
                            code: "APP_UNREACHABLE",
                            appId: pod.appId,
                            message: "Invalid pod URL",
                        },
                    }
                }

                const headers = new Headers(fetchInit.headers)
                if (forwardAuthFrom) {
                    for (const key of FORWARDED_AUTH_HEADERS) {
                        if (headers.has(key)) continue
                        const val = forwardAuthFrom.headers.get(key)
                        if (val) headers.set(key, sanitizeHeaderValue(val))
                    }
                }
                stripInternalHeaders(headers)
                applySignedPeerHeaders(headers, {
                    secret: deps.secret,
                    method,
                    pathAndQuery,
                    sourceApp: deps.selfAppId,
                    sourceInstance: deps.selfInstanceId,
                    mode: "direct",
                    hop: 1,
                })

                const targetUrl = `${baseUrl.origin}${baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/+$/, "")}${pathAndQuery}`
                try {
                    const res = await fetch(targetUrl, {
                        ...fetchInit,
                        method,
                        headers,
                        signal: combineSignals(effectiveTimeout, fetchInit.signal),
                    })
                    deps.registry.markPodSuccess(pod.appId, pod.instanceId)
                    const body = await parseResponseBody<T>(res)
                    return {
                        appId: pod.appId,
                        instanceId: pod.instanceId,
                        internalUrl: pod.internalUrl,
                        ok: res.ok,
                        status: res.status,
                        data: res.ok ? body : null,
                        error: res.ok ? null : body,
                    }
                } catch (err) {
                    deps.registry.markPodFailure(pod.appId, pod.instanceId)
                    const timeout = isTimeoutError(err)
                    return {
                        appId: pod.appId,
                        instanceId: pod.instanceId,
                        internalUrl: pod.internalUrl,
                        ok: false,
                        status: timeout ? 504 : 502,
                        data: null,
                        error: {
                            code: timeout ? "APP_TIMEOUT" : "APP_UNREACHABLE",
                            appId: pod.appId,
                            message: err instanceof Error ? err.message : String(err),
                        },
                    }
                }
            }),
        )
    }

    appClient.emit = (topic, payload, options) =>
        deps.transport.emitEvent(topic, payload, options)

    appClient.on = (topic, handler) => deps.transport.onEvent(topic, handler)

    appClient.syncOpenApiTypes = async (options?: OpenApiSyncOptions): Promise<OpenApiSyncResult> => {
        const outputPath = options?.outputPath ?? deps.openApiOutputPath
        if (!outputPath) {
            throw new Error(
                "syncOpenApiTypes requires `outputPath` or `openApiOutputPath` in createDiscovery options",
            )
        }

        const targets: Array<{
            appId: string
            openApiUrl: string
            headers?: Record<string, string>
        }> = []

        if (options?.apps) {
            for (const [rawId, url] of Object.entries(options.apps)) {
                targets.push({ appId: normalizeAppId(rawId), openApiUrl: url })
            }
        } else {
            const apps = deps.registry.listPublicApps()
            for (const app of apps) {
                if (app.id === deps.selfAppId) continue
                const pod = deps.registry.selectPod(app.id)
                if (!pod) continue
                const specPath = pod.openApiSpecPath ?? deps.openApiSpecPath
                const headers = new Headers()
                applySignedPeerHeaders(headers, {
                    secret: deps.secret,
                    method: "GET",
                    pathAndQuery: specPath,
                    sourceApp: deps.selfAppId,
                    sourceInstance: deps.selfInstanceId,
                    mode: "direct",
                    hop: 1,
                })
                const headerRecord: Record<string, string> = {}
                headers.forEach((v, k) => {
                    headerRecord[k] = v
                })
                targets.push({
                    appId: app.id,
                    openApiUrl: `${pod.internalUrl.replace(/\/+$/, "")}${specPath}`,
                    headers: headerRecord,
                })
            }
        }

        return generateDiscoveryTypes(targets, {
            outputPath,
            timeoutMs: options?.timeoutMs,
        })
    }

    return appClient
}
