import type { Logger } from "@logtape/logtape"
import type { RedisClient } from "bun"
import type {
    AnyElysia,
    DefaultEphemeral,
    DefaultMetadata,
    DefaultSingleton,
    Elysia,
} from "elysia"
import type { Treaty } from "@elysia/eden"

/**
 * Ambient registry augmented by OpenAPI-generated `discovery.gen.d.ts`:
 *
 * ```ts
 * declare module "@namelessliberty/shared/discovery" {
 *     interface DiscoveredAppRoutes {
 *         minerva: { ... }
 *     }
 * }
 * ```
 */
export interface DiscoveredAppRoutes {}

export type AppClientErrorCode = "APP_UNAVAILABLE" | "APP_UNREACHABLE" | "APP_TIMEOUT"

export interface AppClientErrorPayload {
    code: AppClientErrorCode
    appId: string
    message: string
}

export type GatewayErrorMap = {
    502: AppClientErrorPayload
    503: AppClientErrorPayload
    504: AppClientErrorPayload
}

type IsRouteLeaf<T> = T extends {
    body: unknown
    headers: unknown
    params: unknown
    query: unknown
    response: Record<number, unknown>
}
    ? true
    : false

export type InjectGatewayErrors<T> = {
    [K in keyof T]: K extends "subscribe"
        ? T[K]
        : IsRouteLeaf<T[K]> extends true
          ? {
                body: T[K] extends { body: infer B } ? B : unknown
                headers: T[K] extends { headers: infer H } ? H : unknown
                params: T[K] extends { params: infer P } ? P : {}
                query: T[K] extends { query: infer Q } ? Q : unknown
                response: (T[K] extends { response: infer R extends Record<number, unknown> }
                    ? R
                    : {}) &
                    GatewayErrorMap
            }
          : T[K] extends Record<string, unknown>
            ? InjectGatewayErrors<T[K]>
            : T[K]
}

export type SyntheticOpenApiApp<Routes extends Record<any, any>> = Elysia<
    "",
    "local",
    DefaultSingleton,
    { typebox: {}; error: [] },
    DefaultMetadata,
    InjectGatewayErrors<Routes>,
    DefaultEphemeral,
    DefaultEphemeral
>

export interface DynamicTreatyResponse<T = any> {
    data: T | null
    error: {
        status: number
        value: AppClientErrorPayload | unknown
    } | null
    status: number
    response: Response
    headers: Headers
}

export interface DynamicEdenClient {
    get: (options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    head: (options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    post: (body?: unknown, options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    put: (body?: unknown, options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    patch: (body?: unknown, options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    delete: (body?: unknown, options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    options: (body?: unknown, options?: Record<string, unknown>) => Promise<DynamicTreatyResponse>
    (params: Record<string, string | number>): DynamicEdenClient
    [segment: string]: any
}

export type PeerAuthMode = "direct" | "proxy"

export interface VerifiedPeerContext {
    sourceApp: string
    sourceInstance: string
    mode: PeerAuthMode
    clientIp?: string
    hop: number
}

export interface DiscoveryAppMetadata {
    id: string
    name: string
    description?: string
    version?: string
    gradient?: string
    logo?: string
    url: string
}

export interface PublicAppInfo extends DiscoveryAppMetadata {
    lastSeenAt: string
}

export interface PodInstanceRecord {
    appId: string
    instanceId: string
    internalUrl: string
    metadata: DiscoveryAppMetadata
    startedAt: string
    lastSeenAt: string
    seq: number
    openApiSpecPath?: string
}

export interface DiscoveryGossipPayload {
    sender: PodInstanceRecord
    pods: PodInstanceRecord[]
    leave?: {
        appId: string
        instanceId: string
        seq: number
    }
}

export interface DiscoveryEventEnvelope<T = unknown> {
    eventId: string
    topic: string
    sourceApp: string
    sourceInstance: string
    targetApp?: string
    timestamp: string
    payload: T
}

export type DiscoveryEventHandler<T = unknown> = (
    payload: T,
    envelope: DiscoveryEventEnvelope<T>,
) => void | Promise<void>

export interface AppClientCallOptions {
    /** Per-request timeout in ms. Defaults to discovery `defaultTimeoutMs` (3000ms). */
    timeoutMs?: number
    /** Wait briefly for an initial pod to appear before returning 503. Defaults to false (0ms). */
    waitForDiscovery?: boolean
    /** Max wait duration when `waitForDiscovery` is true. Defaults to 2000ms. */
    waitTimeoutMs?: number
    /** Optional incoming Request whose `cookie` / `authorization` / API key headers are forwarded. */
    forwardAuthFrom?: Request
    /** Additional headers attached to the outgoing request. */
    headers?: Record<string, string>
}

export interface AppClientFetchInit extends RequestInit {
    timeoutMs?: number
    waitForDiscovery?: boolean
    waitTimeoutMs?: number
    forwardAuthFrom?: Request
}

export interface AppClientFetchResult<T = unknown> {
    available: boolean
    ok: boolean
    status: number
    data: T | null
    error: AppClientErrorPayload | unknown | null
    response: Response | null
}

export interface BroadcastResult<T = unknown> {
    appId: string
    instanceId: string
    internalUrl: string
    ok: boolean
    status: number
    data: T | null
    error: AppClientErrorPayload | unknown | null
}

export interface OpenApiSyncOptions {
    /** Output path for the generated `.d.ts` file. Defaults to discovery `openApiOutputPath`. */
    outputPath?: string
    /** Optional explicit `{ [appId]: openApiJsonUrl }` overrides (for CLI usage). */
    apps?: Record<string, string>
    /** Per-peer OpenAPI fetch timeout in ms. Defaults to 5000ms. */
    timeoutMs?: number
}

export interface OpenApiSyncResult {
    outputPath: string
    syncedApps: string[]
    skippedApps: string[]
    failedApps: Record<string, string>
    changed: boolean
}

export interface AppClient {
    /** Typed Eden Treaty client using OpenAPI-generated `DiscoveredAppRoutes`. */
    <AppId extends keyof DiscoveredAppRoutes & string>(
        appId: AppId,
        options?: AppClientCallOptions,
    ): DiscoveredAppRoutes[AppId] extends Record<any, any>
        ? Treaty.Create<SyntheticOpenApiApp<DiscoveredAppRoutes[AppId]>>
        : DynamicEdenClient

    /** Explicit Elysia `App` generic or dynamic unsynced app client. */
    <App extends AnyElysia = never>(
        appId: string,
        options?: AppClientCallOptions,
    ): [App] extends [never] ? DynamicEdenClient : Treaty.Create<App>

    /** Synchronous O(1) availability check against the local pod registry. */
    isAvailable(appId: string): boolean
    /** Returns true if a healthy pod is already known or appears within `timeoutMs`. */
    ensureAvailable(appId: string, timeoutMs?: number): Promise<boolean>
    /** Returns sanitized public metadata for a discovered app, or null if offline. */
    getApp(appId: string): PublicAppInfo | null
    /** Returns sanitized public metadata for all active apps in the mesh. */
    listApps(): PublicAppInfo[]
    /** Non-throwing raw HTTP call to a peer app (HMAC `mode: "direct"`, zero rate-limits). */
    fetch<T = unknown>(
        appId: string,
        path: string,
        init?: AppClientFetchInit,
    ): Promise<AppClientFetchResult<T>>
    /** Broadcasts a direct signed HTTP request to all live pods of `appId` (or `"*"` for all peer pods). */
    broadcast<T = unknown>(
        target: string,
        path: string,
        init?: AppClientFetchInit,
    ): Promise<BroadcastResult<T>[]>
    /** Emits a deduplicated event over Redis Pub/Sub with automatic P2P HTTP fallback. */
    emit<T = unknown>(
        topic: string,
        payload: T,
        options?: { targetApp?: string },
    ): Promise<void>
    /** Subscribes to inter-app events for `topic`. Returns an unsubscribe function. */
    on<T = unknown>(topic: string, handler: DiscoveryEventHandler<T>): () => void
    /** Fetches `/openapi/json` from discovered peers (or explicit URLs) and writes `discovery.gen.d.ts`. */
    syncOpenApiTypes(options?: OpenApiSyncOptions): Promise<OpenApiSyncResult>
}

export type DiscoveryMode = "production" | "development" | "testing" | (string & {})

export interface PathProxyRule {
    /** URL pathname prefix to proxy when no `x-target-app` header is present (e.g. `"/profile/assets/"`). */
    prefix: string
    /** Target app ID to proxy matching requests to (e.g. `"eleuthia"`). */
    appId: string
}

export interface DiscoveryOptions {
    /** Public metadata describing this app. `app.id` is normalized to lowercase. */
    app: DiscoveryAppMetadata
    /** Local HTTP port this Elysia instance listens on. */
    port: number
    /** Shared HMAC-SHA256 secret (`INTERNAL_SERVICE_SECRET`). Required outside AOT builds. */
    secret: string
    /** Optional shared Bun RedisClient. Discovery continues via P2P gossip if omitted or offline. */
    redis?: RedisClient | null
    /** Explicit reachable internal pod URL (`DISCOVERY_URL`). Auto-detected if omitted. */
    internalUrl?: string
    /** Kubernetes headless service DNS name (`DISCOVERY_DNS`) for SRV/A peer bootstrapping. */
    dnsService?: string
    /** Explicit bootstrap peer URLs (`DISCOVERY_SEEDS`). */
    seeds?: readonly string[]
    /** Local dev port sweep range. Defaults to `[11000, 11030]` when `mode` is `"development"`/`"dev"`. */
    devPortRange?: readonly [number, number] | false
    /** Local dev UDP beacon port. Defaults to `41234` when `mode` is `"development"`/`"dev"`. */
    udpPort?: number | false
    /** Runtime mode returned in `GET /apps` (e.g. `"production"`, `"development"`, `"testing"`, or any custom string). */
    mode?: DiscoveryMode
    /** Mounts public sanitized `GET /apps`. Defaults to `true`. */
    exposeAppsEndpoint?: boolean
    /**
     * Optional custom path-prefix proxy rules for requests that cannot carry `x-target-app`.
     * Note: `/:appId/assets/*` is already proxied automatically to `:appId` by default.
     */
    pathProxyRules?: readonly PathProxyRule[]
    /** Origin validator used to enforce CSRF on mutating cookie-bearing browser requests before proxying. */
    isAllowedOrigin?: (request: Request) => boolean
    /** Optional LogTape logger. */
    logger?: Logger
    /** Heartbeat and gossip interval in ms. Defaults to `15_000`. */
    heartbeatIntervalMs?: number
    /** Pod record TTL in ms before expiration. Defaults to `45_000`. */
    instanceTtlMs?: number
    /** Path where this app exposes its OpenAPI JSON spec. Defaults to `"/openapi/json"`. */
    openApiSpecPath?: string
    /** Automatically sync peer OpenAPI types in the background when new apps join. Defaults to `false`. */
    autoSyncTypes?: boolean
    /** Output path for auto-synced OpenAPI TypeScript definitions (`discovery.gen.d.ts`). */
    openApiOutputPath?: string
    /** Default per-call timeout in ms for `appClient`. Defaults to `3_000`. */
    defaultTimeoutMs?: number
    /** Trust incoming `x-forwarded-for` / `x-real-ip` / `cf-connecting-ip` headers for client IP resolution. Defaults to `false`. */
    trustProxyHeaders?: boolean
    /** Number of random peers to gossip with per tick. Defaults to `3`. */
    gossipFanout?: number
    /** Explicit instance ID (mostly useful for deterministic logging/tests). Defaults to `crypto.randomUUID()`. */
    instanceId?: string
    /** Redis key/channel namespace prefix. Defaults to `"nl:discovery"`. */
    redisPrefix?: string
}

export interface RateLimitSkipContext {
    request: Request
}

export interface RateLimitKeyContext {
    request: Request
    server?: { requestIP?: (request: Request) => { address: string } | null } | null
}
