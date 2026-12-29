import { Elysia, inAotBuild } from "elysia"
import { websocket } from "elysia/websocket"
import { createAppClient } from "./app-client.ts"
import { HEADER_TARGET_APP, verifyPeerRequest } from "./auth.ts"
import { extractClientIp, normalizeAppId, resolveInternalPodUrl } from "./network.ts"
import {
    createProxyController,
    DEFAULT_PATH_PROXY_RULES,
    resolvePathProxyTarget,
    WS_PROXY_INTERNAL_PREFIX,
} from "./proxy.ts"
import { PeerRegistry } from "./registry.ts"
import {
    DISCOVERY_EVENTS_PATH,
    DISCOVERY_GOSSIP_PATH,
    DISCOVERY_STATE_PATH,
    DiscoveryTransport,
} from "./transports.ts"
import type {
    DiscoveryEventEnvelope,
    DiscoveryGossipPayload,
    DiscoveryOptions,
    PodInstanceRecord,
    RateLimitKeyContext,
    RateLimitSkipContext,
} from "./types.ts"

const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_INSTANCE_TTL_MS = 45_000
const DEFAULT_TIMEOUT_MS = 3_000
const DEFAULT_GOSSIP_FANOUT = 3
const DEFAULT_OPENAPI_SPEC_PATH = "/openapi/json"
const DEFAULT_DEV_PORT_RANGE: readonly [number, number] = [11000, 11030]
const DEFAULT_DEV_UDP_PORT = 41234
const DEFAULT_REDIS_PREFIX = "nl:discovery"
const AUTO_SYNC_DEBOUNCE_MS = 1_500
const ACTIVE_DISCOVERY_KEY = Symbol.for("namelessliberty.discovery.active")

interface ActiveDiscoveryEntry {
    instanceId: string
    stop: () => Promise<void>
    disposeSync: () => void
}

function getActiveDiscoveryMap(): Map<string, ActiveDiscoveryEntry> {
    const g = globalThis as Record<PropertyKey, unknown>
    let map = g[ACTIVE_DISCOVERY_KEY] as Map<string, ActiveDiscoveryEntry> | undefined
    if (!map) {
        map = new Map()
        g[ACTIVE_DISCOVERY_KEY] = map
    }
    return map
}

interface WsBridgeState {
    upstream: WebSocket
    pending: Array<string | ArrayBuffer | Uint8Array>
    closed: boolean
}

export function createDiscovery(options: DiscoveryOptions) {
    const aot = inAotBuild()
    const secret = options.secret?.trim() ?? ""
    if (!aot && !secret) {
        throw new Error(
            "[discovery] INTERNAL_SERVICE_SECRET is required at startup (cannot be empty outside AOT build).",
        )
    }

    const selfAppId = normalizeAppId(options.app.id)
    const internalUrl = resolveInternalPodUrl({
        explicitUrl: options.internalUrl,
        port: options.port,
    })
    const hotKey = `${selfAppId}:${options.port}:${internalUrl}`
    const activeMap = getActiveDiscoveryMap()
    const previous = !aot && !options.instanceId ? activeMap.get(hotKey) : undefined
    if (previous) {
        previous.disposeSync()
        void previous.stop().catch(() => {})
        activeMap.delete(hotKey)
    }

    const selfInstanceId = options.instanceId ?? previous?.instanceId ?? crypto.randomUUID()
    const startedAt = new Date().toISOString()
    const mode = options.mode?.trim() || "production"
    const isDevMode = mode === "development" || mode === "dev"
    const openApiSpecPath = options.openApiSpecPath ?? DEFAULT_OPENAPI_SPEC_PATH
    const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS
    const instanceTtlMs = options.instanceTtlMs ?? DEFAULT_INSTANCE_TTL_MS
    const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS
    const gossipFanout = options.gossipFanout ?? DEFAULT_GOSSIP_FANOUT
    const redisPrefix = options.redisPrefix ?? DEFAULT_REDIS_PREFIX
    const exposeAppsEndpoint = options.exposeAppsEndpoint ?? true
    const devPortRange =
        options.devPortRange !== undefined
            ? options.devPortRange
            : isDevMode
              ? DEFAULT_DEV_PORT_RANGE
              : false
    const udpPort =
        options.udpPort !== undefined ? options.udpPort : isDevMode ? DEFAULT_DEV_UDP_PORT : false

    let syncTimer: ReturnType<typeof setTimeout> | null = null

    const registry = new PeerRegistry({
        selfAppId,
        selfInstanceId,
        instanceTtlMs,
        onAppJoined: () => {
            if (!options.autoSyncTypes || !options.openApiOutputPath || aot) return
            if (syncTimer) clearTimeout(syncTimer)
            syncTimer = setTimeout(() => {
                syncTimer = null
                void appClient.syncOpenApiTypes().catch((err) => {
                    options.logger?.warning("OpenAPI auto-sync failed: {error}", {
                        error: err instanceof Error ? err.message : String(err),
                    })
                })
            }, AUTO_SYNC_DEBOUNCE_MS)
        },
    })

    const buildSelfRecord = (seq: number): PodInstanceRecord => ({
        appId: selfAppId,
        instanceId: selfInstanceId,
        internalUrl,
        metadata: {
            ...options.app,
            id: selfAppId,
        },
        startedAt,
        lastSeenAt: new Date().toISOString(),
        seq,
        openApiSpecPath,
    })

    registry.setSelf(buildSelfRecord(1))

    const transport = new DiscoveryTransport({
        selfAppId,
        selfInstanceId,
        selfPort: options.port,
        secret,
        registry,
        redis: aot ? null : options.redis,
        redisPrefix,
        dnsService: options.dnsService,
        seeds: options.seeds ?? [],
        devPortRange: aot ? false : devPortRange,
        udpPort: aot ? false : udpPort,
        heartbeatIntervalMs,
        instanceTtlMs,
        gossipFanout,
        logger: options.logger,
        buildSelfRecord,
    })

    const appClient = createAppClient({
        selfAppId,
        selfInstanceId,
        secret,
        registry,
        transport,
        defaultTimeoutMs,
        openApiSpecPath,
        openApiOutputPath: options.openApiOutputPath,
        logger: options.logger,
    })

    const pathProxyRules = options.pathProxyRules ?? DEFAULT_PATH_PROXY_RULES

    const proxy = createProxyController({
        selfAppId,
        selfInstanceId,
        secret,
        registry,
        ensurePeerDiscovery: () => transport.ensurePeerDiscovery(),
        isAllowedOrigin: options.isAllowedOrigin,
        trustProxyHeaders: options.trustProxyHeaders,
        pathProxyRules,
        logger: options.logger,
    })

    const isTrustedPeerRequest = (request: Request): boolean => {
        return verifyPeerRequest(request, secret) !== null
    }

    const isDirectPeerRequest = (request: Request): boolean => {
        const verified = verifyPeerRequest(request, secret)
        return verified !== null && verified.mode === "direct"
    }

    const shouldSkipRateLimit = (ctx: RateLimitSkipContext): boolean => {
        if (isDirectPeerRequest(ctx.request)) return true
        const rawTarget = ctx.request.headers.get(HEADER_TARGET_APP)
        let targetId = rawTarget ? normalizeAppId(rawTarget) : ""
        if (!targetId) {
            try {
                const candidate = resolvePathProxyTarget(
                    new URL(ctx.request.url).pathname,
                    pathProxyRules,
                )
                if (candidate && candidate !== selfAppId && registry.selectPod(candidate)) {
                    targetId = candidate
                }
            } catch {
                return false
            }
        }
        return targetId.length > 0 && targetId !== selfAppId
    }

    const rateLimitKeyGenerator = (ctx: RateLimitKeyContext): string => {
        const verified = verifyPeerRequest(ctx.request, secret)
        if (verified?.mode === "proxy" && verified.clientIp) {
            return verified.clientIp
        }
        return extractClientIp(ctx.request, ctx.server, options.trustProxyHeaders)
    }

    const wsBridges = new WeakMap<object, WsBridgeState>()

    const discoveryInfo = {
        appId: selfAppId,
        instanceId: selfInstanceId,
        internalUrl,
        registry,
        isTrustedPeerRequest,
        isDirectPeerRequest,
    }

    const appsRoutePlugin = exposeAppsEndpoint
        ? new Elysia({ name: `discovery-apps-${selfAppId}`, seed: selfInstanceId }).get(
              "/apps",
              {
                  detail: {
                      summary: "List all discovered active applications",
                      tags: ["System"],
                  },
              },
              () => ({
                  apps: registry.listPublicApps(),
                  mode,
              }),
          )
        : new Elysia({ name: `discovery-apps-disabled-${selfAppId}`, seed: selfInstanceId })

    const disposeSync = () => {
        if (syncTimer) {
            clearTimeout(syncTimer)
            syncTimer = null
        }
        transport.disposeSync()
    }

    const stopDiscovery = async () => {
        if (syncTimer) {
            clearTimeout(syncTimer)
            syncTimer = null
        }
        if (aot) return
        await transport.stop()
        if (activeMap.get(hotKey)?.stop === stopDiscovery) {
            activeMap.delete(hotKey)
        }
    }

    if (!aot && !options.instanceId) {
        activeMap.set(hotKey, {
            instanceId: selfInstanceId,
            disposeSync,
            stop: stopDiscovery,
        })
    }

    let plugin = new Elysia({ name: `discovery-${selfAppId}`, seed: selfInstanceId })
        .use(websocket())
        .decorate("appClient", appClient)
        .decorate("discovery", discoveryInfo)
        .onStart(async () => {
            if (aot) return
            const started = await transport.start()
            if (!started) return
            options.logger?.info(
                "Discovery started for {appId} ({instanceId}) at {internalUrl}",
                { appId: selfAppId, instanceId: selfInstanceId, internalUrl },
            )
        })
        .onStop(async () => {
            await stopDiscovery()
        })
        .onRequest(async ({ request, server }) => {
            return proxy.handleOnRequest(request, server)
        })
        .get(
            DISCOVERY_STATE_PATH,
            { detail: { hide: true } },
            ({ request, set }) => {
                if (!isDirectPeerRequest(request)) {
                    set.status = 401
                    return { error: "Unauthorized" }
                }
                return {
                    self: registry.getSelf(),
                    pods: registry.getAllActiveRecords(),
                }
            },
        )
        .post(
            DISCOVERY_GOSSIP_PATH,
            { detail: { hide: true } },
            ({ request, body, set }) => {
                if (!isDirectPeerRequest(request)) {
                    set.status = 401
                    return { error: "Unauthorized" }
                }
                return transport.handleIncomingGossip(body as DiscoveryGossipPayload)
            },
        )
        .post(
            DISCOVERY_EVENTS_PATH,
            { detail: { hide: true } },
            async ({ request, body, set }) => {
                if (!isDirectPeerRequest(request)) {
                    set.status = 401
                    return { error: "Unauthorized" }
                }
                const accepted = await transport.dispatchIncomingEvent(
                    body as DiscoveryEventEnvelope,
                )
                return { ok: true, accepted }
            },
        )
        .ws(`${WS_PROXY_INTERNAL_PREFIX}:token`, {
            detail: { hide: true },
            beforeHandle(ctx) {
                // Elysia v2 runs WS beforeHandle on both upgrade and per-message.
                // Skip re-checking the single-use upgrade token once the bridge is open.
                const maybeWs = (ctx as { ws?: { raw?: object } }).ws
                if (maybeWs?.raw && wsBridges.has(maybeWs.raw)) return

                const intent = proxy.peekWsIntent(ctx.params.token)
                if (!intent) {
                    ctx.set.status = 404
                    return "Not Found"
                }
            },
            open(ws) {
                const token = (ws as unknown as { params?: { token?: string } }).params?.token
                const intent = token ? proxy.consumeWsIntent(token) : null
                if (!intent) {
                    ws.close(1008, "Not Found")
                    return
                }

                const upstreamBase = intent.pod.internalUrl
                    .replace(/^http:/, "ws:")
                    .replace(/^https:/, "wss:")
                    .replace(/\/+$/, "")
                const upstreamUrl = `${upstreamBase}${intent.originalPathAndQuery}`

                const WsCtor = WebSocket as unknown as new (
                    url: string,
                    protocolsOrOptions: { headers: Record<string, string>; protocols?: string[] },
                ) => WebSocket
                const upstream = new WsCtor(upstreamUrl, {
                    headers: intent.headers,
                    ...(intent.protocols.length > 0 ? { protocols: intent.protocols } : {}),
                })
                upstream.binaryType = "arraybuffer"

                const bridge: WsBridgeState = {
                    upstream,
                    pending: [],
                    closed: false,
                }
                wsBridges.set(ws.raw, bridge)

                upstream.addEventListener("open", () => {
                    registry.markPodSuccess(intent.targetAppId, intent.pod.instanceId)
                    while (bridge.pending.length > 0 && upstream.readyState === WebSocket.OPEN) {
                        const frame = bridge.pending.shift()
                        if (frame !== undefined) {
                            upstream.send(
                                frame instanceof Uint8Array
                                    ? new Uint8Array(frame)
                                    : frame,
                            )
                        }
                    }
                })

                upstream.addEventListener("message", (event) => {
                    if (bridge.closed || ws.readyState !== 1) return
                    const data = event.data
                    if (typeof data === "string") {
                        ws.raw.sendText(data)
                    } else if (data instanceof ArrayBuffer) {
                        ws.raw.sendBinary(new Uint8Array(data))
                    } else if (ArrayBuffer.isView(data)) {
                        ws.raw.sendBinary(
                            new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
                        )
                    }
                })

                upstream.addEventListener("close", (ev) => {
                    if (bridge.closed) return
                    bridge.closed = true
                    try {
                        ws.close(ev.code || 1000, ev.reason || "")
                    } catch {
                        // Already closed
                    }
                })

                upstream.addEventListener("error", () => {
                    registry.markPodFailure(intent.targetAppId, intent.pod.instanceId)
                    if (bridge.closed) return
                    bridge.closed = true
                    try {
                        ws.close(1011, "Upstream WebSocket error")
                    } catch {
                        // Already closed
                    }
                })
            },
            message(ws, message) {
                const bridge = wsBridges.get(ws.raw)
                if (!bridge || bridge.closed) return
                const frame =
                    typeof message === "string" ||
                    message instanceof ArrayBuffer ||
                    message instanceof Uint8Array
                        ? message
                        : JSON.stringify(message)
                if (bridge.upstream.readyState === WebSocket.OPEN) {
                    bridge.upstream.send(
                        frame instanceof Uint8Array ? new Uint8Array(frame) : frame,
                    )
                } else if (bridge.upstream.readyState === WebSocket.CONNECTING) {
                    bridge.pending.push(frame)
                }
            },
            close(ws, code, reason) {
                const bridge = wsBridges.get(ws.raw)
                if (!bridge || bridge.closed) return
                bridge.closed = true
                try {
                    bridge.upstream.close(code || 1000, reason || "")
                } catch {
                    // Already closed
                }
            },
        })
        .use(appsRoutePlugin)

    return {
        plugin,
        appClient,
        registry,
        stop: stopDiscovery,
        isTrustedPeerRequest,
        isDirectPeerRequest,
        shouldSkipRateLimit,
        rateLimitKeyGenerator,
    }
}

export {
    HEADER_TARGET_APP,
    HEADER_SOURCE_APP,
    HEADER_SOURCE_INSTANCE,
    HEADER_MODE,
    HEADER_TIMESTAMP,
    HEADER_NONCE,
    HEADER_HOP,
    HEADER_CLIENT_IP,
    HEADER_SIGNATURE,
    verifyPeerRequest,
    buildSignedPeerHeaders,
    applySignedPeerHeaders,
    stripInternalHeaders,
} from "./auth.ts"
export {
    parseDevPortRange,
    parseSeedsList,
    parseUdpPort,
    resolveInternalPodUrl,
    normalizeAppId,
} from "./network.ts"
export { PeerRegistry } from "./registry.ts"
export { generateDiscoveryTypes, runDiscoveryTypesSyncCli } from "./codegen.ts"
export {
    DISCOVERY_GOSSIP_PATH,
    DISCOVERY_EVENTS_PATH,
    DISCOVERY_STATE_PATH,
} from "./transports.ts"
export type {
    AppClient,
    AppClientCallOptions,
    AppClientErrorCode,
    AppClientErrorPayload,
    AppClientFetchInit,
    AppClientFetchResult,
    BroadcastResult,
    DiscoveredAppRoutes,
    DiscoveryAppMetadata,
    DiscoveryEventEnvelope,
    DiscoveryEventHandler,
    DiscoveryGossipPayload,
    DiscoveryMode,
    DiscoveryOptions,
    DynamicEdenClient,
    DynamicTreatyResponse,
    GatewayErrorMap,
    InjectGatewayErrors,
    OpenApiSyncOptions,
    OpenApiSyncResult,
    PeerAuthMode,
    PodInstanceRecord,
    PublicAppInfo,
    RateLimitKeyContext,
    RateLimitSkipContext,
    SyntheticOpenApiApp,
    VerifiedPeerContext,
} from "./types.ts"
