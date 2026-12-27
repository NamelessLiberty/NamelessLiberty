import { randomBytes } from "node:crypto"
import type { Logger } from "@logtape/logtape"
import { verifyCsrfOrigin } from "../csrf.ts"
import {
    applySignedPeerHeaders,
    HEADER_TARGET_APP,
    stripInternalHeaders,
    verifyPeerRequest,
} from "./auth.ts"
import {
    extractClientIp,
    isSafeProxyPath,
    normalizeAppId,
    sanitizeHeaderValue,
    validatePeerBaseUrl,
} from "./network.ts"
import type { PeerRegistry } from "./registry.ts"
import type { AppClientErrorPayload, PathProxyRule, PodInstanceRecord } from "./types.ts"

export const WS_PROXY_INTERNAL_PREFIX = "/_discovery/ws-proxy/"

/**
 * Matches `/<appId>/assets/<asset...>` so browser `<img>` / media requests
 * (which cannot send `x-target-app`) automatically proxy to `<appId>`.
 */
const APP_ASSETS_RE = /^\/([a-z0-9][a-z0-9_-]*)\/assets\/.+$/i

export const DEFAULT_PATH_PROXY_RULES: readonly PathProxyRule[] = []

export function resolvePathProxyTarget(
    pathname: string,
    rules: readonly PathProxyRule[] = DEFAULT_PATH_PROXY_RULES,
): string | null {
    const assetMatch = APP_ASSETS_RE.exec(pathname)
    if (assetMatch) {
        const target = normalizeAppId(assetMatch[1]!)
        if (target) return target
    }
    for (const rule of rules) {
        if (pathname.startsWith(rule.prefix)) {
            const target = normalizeAppId(rule.appId)
            if (target) return target
        }
    }
    return null
}

const FORWARDED_REQUEST_HEADERS = [
    "cookie",
    "authorization",
    "x-api-key",
    "apikey",
    "content-type",
    "accept",
    "accept-language",
    "cache-control",
    "if-none-match",
    "if-modified-since",
    "range",
    "last-event-id",
    "user-agent",
    "origin",
    "sec-fetch-site",
] as const

const SKIPPED_RESPONSE_HEADERS = new Set([
    "transfer-encoding",
    "connection",
    "keep-alive",
    "content-encoding",
    "content-length",
    "set-cookie",
])

const MAX_BUFFERED_RETRY_BYTES = 64 * 1024
const WS_INTENT_TTL_MS = 15_000

export interface WsProxyIntent {
    token: string
    targetAppId: string
    originalPathAndQuery: string
    pod: PodInstanceRecord
    clientIp: string
    headers: Record<string, string>
    protocols: string[]
    expiresAt: number
}

export interface ProxyHandlerOptions {
    selfAppId: string
    selfInstanceId: string
    secret: string
    registry: PeerRegistry
    ensurePeerDiscovery: () => Promise<void>
    isAllowedOrigin?: (request: Request) => boolean
    trustProxyHeaders?: boolean
    pathProxyRules?: readonly PathProxyRule[]
    logger?: Logger
}

function makeGatewayError(
    status: 502 | 503 | 504 | 508,
    code: AppClientErrorPayload["code"] | "PROXY_LOOP",
    appId: string,
    message: string,
): Response {
    return Response.json({ code, appId, message }, { status })
}

function copySafeRequestHeaders(source: Request): Headers {
    const headers = new Headers()
    for (const key of FORWARDED_REQUEST_HEADERS) {
        const raw = source.headers.get(key)
        if (!raw) continue
        const val = sanitizeHeaderValue(raw)
        if (val) headers.set(key, val)
    }
    stripInternalHeaders(headers)
    return headers
}

function copyUpstreamResponseHeaders(upstream: Response): Headers {
    const resHeaders = new Headers()
    upstream.headers.forEach((value, key) => {
        if (!SKIPPED_RESPONSE_HEADERS.has(key.toLowerCase())) {
            resHeaders.set(key, value)
        }
    })
    for (const cookie of upstream.headers.getSetCookie()) {
        resHeaders.append("set-cookie", cookie)
    }
    return resHeaders
}

async function prepareRetryableBody(
    request: Request,
): Promise<{ body: RequestInit["body"] | undefined; retryable: boolean }> {
    const method = request.method.toUpperCase()
    if (method === "GET" || method === "HEAD") {
        return { body: undefined, retryable: true }
    }
    if (!request.body) {
        return { body: undefined, retryable: true }
    }

    const contentLengthHeader = request.headers.get("content-length")
    if (contentLengthHeader) {
        const len = Number(contentLengthHeader)
        if (Number.isFinite(len) && len >= 0 && len <= MAX_BUFFERED_RETRY_BYTES) {
            return { body: await request.arrayBuffer(), retryable: true }
        }
        return { body: request.body, retryable: false }
    }

    // Small unknown-length JSON/form payloads can be buffered up to the retry threshold
    const contentType = request.headers.get("content-type") ?? ""
    if (
        contentType.includes("application/json") ||
        contentType.includes("application/x-www-form-urlencoded") ||
        contentType.includes("text/")
    ) {
        const reader = request.body.getReader()
        const chunks: Uint8Array[] = []
        let total = 0
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            chunks.push(value)
            if (total > MAX_BUFFERED_RETRY_BYTES) {
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        for (const c of chunks) controller.enqueue(c)
                    },
                    async pull(controller) {
                        const next = await reader.read()
                        if (next.done) controller.close()
                        else controller.enqueue(next.value)
                    },
                    cancel(reason) {
                        return reader.cancel(reason)
                    },
                })
                return { body: stream, retryable: false }
            }
        }
        const combined = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
            combined.set(chunk, offset)
            offset += chunk.byteLength
        }
        return { body: combined, retryable: true }
    }

    return { body: request.body, retryable: false }
}

export function createProxyController(options: ProxyHandlerOptions) {
    const wsIntents = new Map<string, WsProxyIntent>()

    const sweepWsIntents = () => {
        const now = Date.now()
        for (const [token, intent] of wsIntents) {
            if (intent.expiresAt <= now) wsIntents.delete(token)
        }
    }

    const peekWsIntent = (token: string): WsProxyIntent | null => {
        sweepWsIntents()
        const intent = wsIntents.get(token)
        if (!intent || intent.expiresAt <= Date.now()) return null
        return intent
    }

    const consumeWsIntent = (token: string): WsProxyIntent | null => {
        sweepWsIntents()
        const intent = wsIntents.get(token)
        if (!intent) return null
        wsIntents.delete(token)
        if (intent.expiresAt <= Date.now()) return null
        return intent
    }

    const resolveTargetPod = async (targetAppId: string): Promise<PodInstanceRecord | null> => {
        let pod = options.registry.selectPod(targetAppId)
        if (!pod) {
            await options.ensurePeerDiscovery()
            pod = options.registry.selectPod(targetAppId)
        }
        return pod
    }

    const handleHttpProxy = async (
        request: Request,
        server: { requestIP?: (request: Request) => { address: string } | null } | null | undefined,
        targetAppId: string,
    ): Promise<Response> => {
        const verified = verifyPeerRequest(request, options.secret)
        const reqUrl = new URL(request.url)
        const pathAndQuery = `${reqUrl.pathname}${reqUrl.search}`
        if (verified && verified.hop >= 1) {
            options.logger?.warning(
                "Proxy {method} {path} -> {targetApp} rejected (508 loop limit)",
                { method: request.method, path: pathAndQuery, targetApp: targetAppId },
            )
            return makeGatewayError(
                508,
                "PROXY_LOOP",
                targetAppId,
                `Refusing to proxy request to '${targetAppId}': hop limit exceeded`,
            )
        }

        if (!verified && options.isAllowedOrigin && !verifyCsrfOrigin(request, options.isAllowedOrigin)) {
            options.logger?.warning(
                "Proxy {method} {path} -> {targetApp} rejected (403 CSRF)",
                { method: request.method, path: pathAndQuery, targetApp: targetAppId },
            )
            return new Response("Forbidden", { status: 403 })
        }

        if (!isSafeProxyPath(reqUrl.pathname)) {
            options.logger?.warning(
                "Proxy {method} {path} -> {targetApp} rejected (400 invalid path)",
                { method: request.method, path: pathAndQuery, targetApp: targetAppId },
            )
            return Response.json({ error: "Invalid proxy path" }, { status: 400 })
        }

        const firstPod = await resolveTargetPod(targetAppId)
        if (!firstPod) {
            options.logger?.warning(
                "Proxy {method} {path} -> {targetApp} failed (503 unavailable)",
                { method: request.method, path: pathAndQuery, targetApp: targetAppId },
            )
            return makeGatewayError(
                503,
                "APP_UNAVAILABLE",
                targetAppId,
                `App '${targetAppId}' is not currently available`,
            )
        }

        const startedAt = performance.now()
        const clientIp = verified?.clientIp ?? extractClientIp(request, server, options.trustProxyHeaders)
        const { body, retryable } = await prepareRetryableBody(request)
        const tried = new Set<string>()

        let currentPod: PodInstanceRecord | null = firstPod
        const maxAttempts = retryable ? 2 : 1

        for (let attempt = 0; attempt < maxAttempts && currentPod; attempt++) {
            tried.add(currentPod.instanceId)
            const baseUrl = validatePeerBaseUrl(currentPod.internalUrl)
            if (!baseUrl) {
                options.registry.markPodFailure(targetAppId, currentPod.instanceId)
                currentPod = retryable
                    ? options.registry.selectPod(targetAppId, { excludeInstanceIds: tried })
                    : null
                continue
            }

            const targetUrl = `${baseUrl.origin}${baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/+$/, "")}${pathAndQuery}`
            const headers = copySafeRequestHeaders(request)
            applySignedPeerHeaders(headers, {
                secret: options.secret,
                method: request.method,
                pathAndQuery,
                sourceApp: options.selfAppId,
                sourceInstance: options.selfInstanceId,
                mode: "proxy",
                hop: (verified?.hop ?? 0) + 1,
                clientIp,
            })

            try {
                const upstream = await fetch(targetUrl, {
                    method: request.method,
                    headers,
                    body: attempt === 0 ? body : body,
                    redirect: "manual",
                })
                options.registry.markPodSuccess(targetAppId, currentPod.instanceId)
                const durationMs = (performance.now() - startedAt).toFixed(2)
                const logProps = {
                    method: request.method,
                    path: pathAndQuery,
                    targetApp: targetAppId,
                    url: targetUrl,
                    status: upstream.status,
                    durationMs,
                }
                if (upstream.status >= 500) {
                    options.logger?.error(
                        "Proxy {method} {path} -> {targetApp} {status} {durationMs} ms",
                        logProps,
                    )
                } else if (upstream.status >= 400) {
                    options.logger?.warning(
                        "Proxy {method} {path} -> {targetApp} {status} {durationMs} ms",
                        logProps,
                    )
                } else {
                    options.logger?.info(
                        "Proxy {method} {path} -> {targetApp} {status} {durationMs} ms",
                        logProps,
                    )
                }
                return new Response(upstream.body, {
                    status: upstream.status,
                    statusText: upstream.statusText,
                    headers: copyUpstreamResponseHeaders(upstream),
                })
            } catch (err) {
                options.registry.markPodFailure(targetAppId, currentPod.instanceId)
                options.logger?.warning(
                    "Proxy to {targetApp} ({url}) failed: {error}",
                    { targetApp: targetAppId, url: targetUrl, error: err },
                )
                currentPod = retryable
                    ? options.registry.selectPod(targetAppId, { excludeInstanceIds: tried })
                    : null
            }
        }

        return makeGatewayError(
            502,
            "APP_UNREACHABLE",
            targetAppId,
            `Upstream app '${targetAppId}' is unreachable`,
        )
    }

    const prepareWsProxy = async (
        request: Request,
        server: { requestIP?: (request: Request) => { address: string } | null } | null | undefined,
        targetAppId: string,
    ): Promise<Response | undefined> => {
        const verified = verifyPeerRequest(request, options.secret)
        const reqUrl = new URL(request.url)
        const pathAndQuery = `${reqUrl.pathname}${reqUrl.search}`
        if (verified && verified.hop >= 1) {
            options.logger?.warning(
                "Proxy WS {path} -> {targetApp} rejected (508 loop limit)",
                { path: pathAndQuery, targetApp: targetAppId },
            )
            return makeGatewayError(
                508,
                "PROXY_LOOP",
                targetAppId,
                `Refusing to proxy WebSocket to '${targetAppId}': hop limit exceeded`,
            )
        }

        if (!isSafeProxyPath(reqUrl.pathname)) {
            options.logger?.warning(
                "Proxy WS {path} -> {targetApp} rejected (400 invalid path)",
                { path: pathAndQuery, targetApp: targetAppId },
            )
            return Response.json({ error: "Invalid proxy path" }, { status: 400 })
        }

        const pod = await resolveTargetPod(targetAppId)
        if (!pod) {
            options.logger?.warning(
                "Proxy WS {path} -> {targetApp} failed (503 unavailable)",
                { path: pathAndQuery, targetApp: targetAppId },
            )
            return makeGatewayError(
                503,
                "APP_UNAVAILABLE",
                targetAppId,
                `App '${targetAppId}' is not currently available`,
            )
        }

        const clientIp = verified?.clientIp ?? extractClientIp(request, server, options.trustProxyHeaders)
        const headers: Record<string, string> = {}
        for (const key of ["cookie", "authorization", "x-api-key", "apikey", "user-agent", "origin"] as const) {
            const val = request.headers.get(key)
            if (val) headers[key] = sanitizeHeaderValue(val)
        }

        const signedHeaders = new Headers(headers)
        applySignedPeerHeaders(signedHeaders, {
            secret: options.secret,
            method: "GET",
            pathAndQuery,
            sourceApp: options.selfAppId,
            sourceInstance: options.selfInstanceId,
            mode: "proxy",
            hop: (verified?.hop ?? 0) + 1,
            clientIp,
        })
        const finalHeaders: Record<string, string> = {}
        signedHeaders.forEach((v, k) => {
            finalHeaders[k] = v
        })

        const protoHeader = request.headers.get("sec-websocket-protocol")
        const protocols = protoHeader
            ? protoHeader
                  .split(",")
                  .map((p) => p.trim())
                  .filter(Boolean)
            : []

        sweepWsIntents()
        const token = randomBytes(16).toString("hex")
        wsIntents.set(token, {
            token,
            targetAppId,
            originalPathAndQuery: pathAndQuery,
            pod,
            clientIp,
            headers: finalHeaders,
            protocols,
            expiresAt: Date.now() + WS_INTENT_TTL_MS,
        })

        options.logger?.info(
            "Proxy WS {path} -> {targetApp} ({url})",
            { path: pathAndQuery, targetApp: targetAppId, url: pod.internalUrl },
        )

        const internalUrl = `${reqUrl.origin}${WS_PROXY_INTERNAL_PREFIX}${token}`
        Object.defineProperty(request, "url", {
            value: internalUrl,
            configurable: true,
        })
        return undefined
    }

    const pathProxyRules = options.pathProxyRules ?? DEFAULT_PATH_PROXY_RULES

    const handleOnRequest = async (
        request: Request,
        server?: { requestIP?: (request: Request) => { address: string } | null } | null,
    ): Promise<Response | undefined> => {
        const rawTarget = request.headers.get(HEADER_TARGET_APP)
        let targetAppId = rawTarget ? normalizeAppId(rawTarget) : ""

        if (!targetAppId) {
            try {
                const pathname = new URL(request.url).pathname
                const candidate = resolvePathProxyTarget(pathname, pathProxyRules)
                if (
                    candidate &&
                    candidate !== options.selfAppId &&
                    options.registry.selectPod(candidate)
                ) {
                    targetAppId = candidate
                }
            } catch {
                return undefined
            }
        }

        if (!targetAppId || targetAppId === options.selfAppId) {
            // Self-targeted requests bypass the proxy entirely with zero extra hop
            return undefined
        }

        const upgrade = request.headers.get("upgrade")
        if (upgrade && upgrade.toLowerCase() === "websocket") {
            return prepareWsProxy(request, server, targetAppId)
        }

        return handleHttpProxy(request, server, targetAppId)
    }

    return {
        handleOnRequest,
        peekWsIntent,
        consumeWsIntent,
    }
}
