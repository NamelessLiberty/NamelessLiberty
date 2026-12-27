import { Elysia, inAotBuild } from "elysia"
import type { RedisClient } from "bun"
import {
    authGuardPlugin,
    createTokenConfig,
    emptyAuthSession,
    EphemeralStore,
    extractBearerOrApiKey,
    getEffectiveAuthOverrides,
    isLikelyJwt,
    isRequestProtected,
    isRequestPublic,
    JwksVerifier,
    normalizeAppId,
    parseApiKey,
    parseScopeString,
    registerRequestAuthPolicy,
    setRequestAuthSession,
    sha256Hex,
    stripAccessTokenPrefix,
    type AccessTokenClaims,
    type AuthOverrides,
    type AuthSession,
    type DiscoveryLike,
    type JwkEntry,
    type SessionUser,
    type TokenPrefixConfig,
    type VerifiedApiKeyResult,
} from "../auth-core/index.ts"
import { SessionRevocationCache } from "./revocation.ts"

export interface LocalAuthProvider {
    getJwks(): Promise<{ keys: JwkEntry[] }>
    verifyApiKey(fullKey: string, appId?: string): Promise<VerifiedApiKeyResult>
    verifyJwt?(
        rawJwt: string,
        options: { issuer?: string },
    ): Promise<{ payload: Record<string, unknown> } | null>
    getUserAccess?(
        userId: string,
        appId?: string,
    ): Promise<{ roles: string[]; permissions: string[] }>
}

export interface EleuthiaSessionOptions {
    /** Identifier of the consuming app (used to validate API key `allowedApps` and app-scoped roles). */
    appId: string
    /** App ID of the auth provider in the discovery mesh. Default: "eleuthia". */
    providerAppId?: string
    /** Explicit issuer URL to enforce on incoming JWT `iss` claims (e.g. `https://eleuthia.nl.com`). */
    issuer?: string
    /** Token prefix / cookie namespace config. Default namespace: "eleuthia". */
    tokens?: Partial<TokenPrefixConfig>
    namespace?: string
    /** Optional discovery instance for P2P JWKS fetch, API key verification, and instant revocation events. */
    discovery?: DiscoveryLike | null
    /** Optional shared Redis client for revocation checks & API key caching. */
    redis?: RedisClient | null
    /** Direct in-process provider hook (used by the provider app itself to avoid self-HTTP calls). */
    localProvider?: LocalAuthProvider
    /** Custom JWKS fetcher fallback (e.g. direct URL fetch when discovery is disabled). */
    jwksUrl?: string
    /** Whether routes require authentication by default when `{ auth: ... }` is omitted. Default: `true`. */
    defaultAuth?: boolean
    /** Whether verified HMAC direct peer requests (`isService`) satisfy `auth: true` routes. Default: `true`. */
    allowServiceBypass?: boolean
    /** Additional public path prefixes exempted from `defaultAuth`. */
    publicPaths?: readonly string[]
    /** Cache TTL for verified API keys in seconds. Default: `60`. */
    apiKeyCacheTtlSeconds?: number
    /** Shared revocation cache instance (optional, created internally if omitted). */
    revocationCache?: SessionRevocationCache
    /** Per-app auth overrides (disable role, permission, public, or auth checks). */
    overrides?: AuthOverrides
}

const DEFAULT_PUBLIC_PATHS: readonly string[] = [
    "/health",
    "/healthz",
    "/livez",
    "/ready",
    "/readyz",
    "/startupz",
    "/openapi",
    "/_discovery/",
    "/.well-known/",
    "/apps",
]

function isPublicPath(pathname: string, paths: readonly string[]): boolean {
    for (const p of paths) {
        if (p.endsWith("/")) {
            if (pathname.startsWith(p)) return true
        } else if (pathname === p || pathname.startsWith(`${p}/`)) {
            return true
        }
    }
    return false
}

function claimsToUser(claims: AccessTokenClaims): SessionUser | null {
    if (typeof claims.sub !== "string" || !claims.sub) return null
    return {
        id: claims.sub,
        username: typeof claims.preferred_username === "string" ? claims.preferred_username : claims.sub,
        email: typeof claims.email === "string" ? claims.email : "",
        emailVerified: Boolean(claims.email_verified),
        displayName: typeof claims.name === "string" ? claims.name : null,
        avatarUrl: typeof claims.picture === "string" ? claims.picture : null,
        totpEnabled: false,
        emailMfaEnabled: false,
        securityVersion: typeof claims.ver === "number" ? claims.ver : 0,
    }
}

export function eleuthiaSession(options: EleuthiaSessionOptions) {
    const aot = inAotBuild()
    const appId = normalizeAppId(options.appId) ?? options.appId
    const providerAppId = normalizeAppId(options.providerAppId) ?? "eleuthia"
    const tokenConfig = createTokenConfig({
        namespace: options.namespace ?? options.tokens?.namespace,
        ...options.tokens,
    })
    const defaultAuth = options.defaultAuth ?? true
    const allowServiceBypass = options.allowServiceBypass ?? true
    const apiKeyCacheTtlSeconds = options.apiKeyCacheTtlSeconds ?? 60
    const publicPaths = [...DEFAULT_PUBLIC_PATHS, ...(options.publicPaths ?? [])]

    const store = new EphemeralStore(aot ? null : options.redis, `${tokenConfig.namespace}:`)
    const revocation =
        options.revocationCache ??
        new SessionRevocationCache({
            store,
            discovery: aot ? null : options.discovery,
        })

    const jwksVerifier = new JwksVerifier({
        fetchJwks: async () => {
            if (options.localProvider) {
                return options.localProvider.getJwks()
            }
            if (options.discovery) {
                const res = await options.discovery.appClient.fetch<{ keys: JwkEntry[] }>(
                    providerAppId,
                    "/.well-known/jwks.json",
                    { timeoutMs: 3_000 },
                )
                if (res.ok && res.data?.keys) return res.data
            }
            if (options.jwksUrl) {
                const res = await fetch(options.jwksUrl)
                if (res.ok) return (await res.json()) as { keys: JwkEntry[] }
            }
            return { keys: [] }
        },
    })

    async function verifyJwtCredential(rawJwt: string): Promise<AuthSession | null> {
        const verified = options.localProvider?.verifyJwt
            ? await options.localProvider.verifyJwt(rawJwt, { issuer: options.issuer })
            : await jwksVerifier.verify(rawJwt, { issuer: options.issuer })

        if (!verified) return null
        const claims = verified.payload as AccessTokenClaims
        const user = claimsToUser(claims)
        if (!user) return null

        // Check instant revocation (sid blacklist + securityVersion floor)
        if (typeof claims.sid === "string" && claims.sid) {
            if (await revocation.isSessionRevoked(claims.sid)) return null
        }
        if (typeof claims.ver === "number") {
            if (await revocation.isSecurityVersionRevoked(user.id, claims.ver)) return null
        }

        const roles = Array.isArray(claims.roles)
            ? claims.roles.filter((r): r is string => typeof r === "string")
            : []
        const permissions = Array.isArray(claims.permissions)
            ? claims.permissions.filter((p): p is string => typeof p === "string")
            : []
        const scopes = parseScopeString(typeof claims.scope === "string" ? claims.scope : undefined)
        const amr = Array.isArray(claims.amr)
            ? claims.amr.filter((m): m is string => typeof m === "string")
            : []
        const kind = typeof claims.cid === "string" && claims.cid ? "oauth" : "session"

        return {
            valid: true,
            kind,
            user,
            sessionId: typeof claims.sid === "string" ? claims.sid : null,
            apiKeyId: null,
            clientId: typeof claims.cid === "string" ? claims.cid : null,
            isService: false,
            scopes,
            roles,
            permissions,
            amr,
            authTime: typeof claims.auth_time === "number" ? claims.auth_time : null,
        }
    }

    async function verifyApiKeyCredential(fullKey: string): Promise<AuthSession | null> {
        const parsed = parseApiKey(fullKey, tokenConfig)
        if (!parsed) return null

        const cacheKey = sha256Hex(`${appId}:${fullKey}`)
        let verified = await revocation.getCachedApiKey(cacheKey)

        if (!verified) {
            if (options.localProvider) {
                verified = await options.localProvider.verifyApiKey(fullKey, appId)
            } else if (options.discovery) {
                const res = await options.discovery.appClient.fetch<VerifiedApiKeyResult>(
                    providerAppId,
                    "/internal/auth/verify-key",
                    {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify({ apiKey: fullKey, appId }),
                        timeoutMs: 3_000,
                    },
                )
                if (res.ok && res.data) {
                    verified = res.data
                }
            }

            if (verified && verified.valid) {
                await revocation.setCachedApiKey(
                    cacheKey,
                    parsed.publicId,
                    verified,
                    apiKeyCacheTtlSeconds,
                )
            }
        }

        if (!verified?.valid || !verified.user) return null
        if (verified.expiresAt && new Date(verified.expiresAt).getTime() <= Date.now()) {
            return null
        }
        if (verified.allowedApps.length > 0 && !verified.allowedApps.includes("*") && !verified.allowedApps.includes(appId)) {
            return null
        }

        return {
            valid: true,
            kind: "apiKey",
            user: verified.user,
            sessionId: null,
            apiKeyId: verified.apiKeyId,
            clientId: null,
            isService: false,
            scopes: verified.scopes,
            roles: verified.roles,
            permissions: verified.permissions,
            amr: ["api_key"],
            authTime: null,
        }
    }

    async function resolveRequestSession(request: Request, cookieToken?: string): Promise<AuthSession> {
        const isService = options.discovery ? options.discovery.isDirectPeerRequest(request) : false
        const token = extractBearerOrApiKey(request.headers, cookieToken)

        if (!token) {
            return emptyAuthSession(isService)
        }

        // Route strictly by RFC-safe prefix or standard JWT format
        if (token.startsWith(tokenConfig.apiKeyPrefix)) {
            const apiKeySession = await verifyApiKeyCredential(token)
            if (apiKeySession) {
                apiKeySession.isService = isService
                return apiKeySession
            }
            return emptyAuthSession(isService)
        }

        if (token.startsWith(tokenConfig.refreshPrefix)) {
            // Refresh tokens must never authenticate resource APIs
            return emptyAuthSession(isService)
        }

        const { rawJwt, prefixed } = stripAccessTokenPrefix(token, tokenConfig)
        if (prefixed || isLikelyJwt(rawJwt)) {
            const jwtSession = await verifyJwtCredential(rawJwt)
            if (jwtSession) {
                jwtSession.isService = isService
                return jwtSession
            }
        }

        return emptyAuthSession(isService)
    }

    const plugin = new Elysia({
        name: `eleuthia-session-${appId}`,
        seed: `${appId}:${tokenConfig.namespace}`,
    })
        .use(authGuardPlugin)
        .decorate("revocationCache", revocation)
        .derive("global", async ({ request, cookie }) => {
            registerRequestAuthPolicy(request, {
                discovery: aot ? null : options.discovery,
                allowServiceBypass,
                overrides: options.overrides,
            })
            const rawCookie = cookie[tokenConfig.accessCookieName]?.value
            const cookieToken = typeof rawCookie === "string" ? rawCookie : undefined
            const session = await resolveRequestSession(request, cookieToken)
            setRequestAuthSession(request, session)
            return {
                session,
                user: session.user,
                isService: session.isService,
            }
        })
        .onBeforeHandle("global", ({ request, session, isService, status }) => {
            if (request.method === "OPTIONS") return
            const overrides = getEffectiveAuthOverrides(request)
            if (overrides.disableAuth) return

            if (isRequestProtected(request)) {
                if (allowServiceBypass && isService) return
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
                return
            }
            if (!defaultAuth) return
            if (!overrides.disablePublic && isRequestPublic(request)) return

            let pathname: string
            try {
                pathname = new URL(request.url).pathname
            } catch {
                pathname = "/"
            }
            if (isPublicPath(pathname, publicPaths)) return
            if (allowServiceBypass && isService) return

            if (!session?.valid || !session.user) {
                return status(401, { error: "Unauthorized" })
            }
        })

    return plugin
}
