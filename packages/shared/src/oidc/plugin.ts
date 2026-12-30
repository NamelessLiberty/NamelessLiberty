import { Elysia, inAotBuild, t } from "elysia"
import type { RedisClient } from "bun"
import {
    authGuardPlugin,
    computeAccessTokenHashClaim,
    createTokenConfig,
    EphemeralStore,
    extractBearerOrApiKey,
    formatAccessToken,
    generateHexId,
    generatePairingCode,
    generateRandomToken,
    generateRefreshToken,
    getRequestAuthSession,
    hashSecret,
    normalizePairingCode,
    parseScopeString,
    safeEqual,
    sha256Base64Url,
    sha256Hex,
    SigningKeyManager,
    stripAccessTokenPrefix,
    verifySecret,
    type AccessTokenClaims,
    type TokenPrefixConfig,
} from "../auth-core/index.ts"
import type { OAuthClientRecord, OidcStorageAdapter, OidcUserClaims } from "./adapter.ts"
import { oidcModels } from "./models.ts"

const AUTH_CODE_TTL_SECONDS = 300
const DEVICE_CODE_TTL_SECONDS = 300
const CONSENT_REQUEST_TTL_SECONDS = 300
const DEVICE_POLL_INTERVAL_SECONDS = 5
const DEFAULT_SCOPES = ["openid", "profile", "email", "offline_access"]

interface StoredAuthCode {
    clientId: string
    userId: string
    redirectUri: string
    scopes: string[]
    codeChallenge: string | null
    codeChallengeMethod: string | null
    nonce: string | null
    sessionId: string | null
    authTime: number
    amr: string[]
}

interface StoredConsentRequest {
    requestId: string
    clientId: string
    clientName: string
    redirectUri: string
    scopes: string[]
    state?: string
    nonce?: string
    codeChallenge?: string
    codeChallengeMethod?: string
    userId: string
    sessionId: string | null
    amr: string[]
}

interface StoredDeviceGrant {
    deviceCode: string
    userCode: string
    normalizedUserCode: string
    clientId: string
    scopes: string[]
    status: "pending" | "approved" | "denied"
    userId: string | null
    sessionId: string | null
    expiresAt: string
    lastPolledAt: number
}

export interface EleuthiaOidcOptions {
    /** Canonical issuer URL (e.g. `https://eleuthia.nl.com`). */
    issuer: string
    /** Token prefix & cookie namespace config. Default: "eleuthia". */
    namespace?: string
    tokens?: Partial<TokenPrefixConfig>
    /** Storage adapter for OAuth clients, consents, refresh tokens, and user claims. */
    adapter: OidcStorageAdapter
    /** Shared `SigningKeyManager` from `createEleuthiaAuth`. If omitted, `adapter.signingKeys` + `encryptionKey` are used. */
    keyManager?: SigningKeyManager
    /** Required only when `keyManager` is not provided. */
    encryptionKey?: string
    /** Whether to mount `/.well-known/jwks.json`. Defaults to `!options.keyManager`. */
    exposeJwksEndpoint?: boolean
    /** Frontend login URL for unauthenticated `/oauth/authorize` redirects. */
    loginUrl: string
    /** Frontend consent URL for third-party `/oauth/authorize` requests. */
    consentUrl: string
    /** Frontend verification URL shown in RFC 8628 device authorization responses. */
    deviceVerificationUrl?: string
    /** Optional Redis client (falls back to in-memory TTL store). */
    redis?: RedisClient | null
    /** Supported scopes advertised in discovery. */
    supportedScopes?: readonly string[]
    /** OAuth access token lifetime in seconds. Default: 900 (15m). */
    accessTtlSeconds?: number
    /** ID token lifetime in seconds. Default: 3600 (1h). */
    idTokenTtlSeconds?: number
    /** OAuth refresh token lifetime in seconds. Default: 2_592_000 (30d). */
    refreshTtlSeconds?: number
    /** Mount `/oauth/clients` CRUD management endpoints. Default: `true`. */
    enableClientManagementRoutes?: boolean
    /** Route prefix for OAuth endpoints. Default: `"/oauth"`. */
    oauthPrefix?: string
}

function appendQuery(baseUrl: string, params: Record<string, string | undefined>): string {
    const url = new URL(baseUrl)
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) url.searchParams.set(k, v)
    }
    return url.toString()
}

function extractClientAuth(
    headers: Headers,
    body: { client_id?: string; client_secret?: string },
): { clientId: string | null; clientSecret: string | null } {
    const authHeader = headers.get("authorization")
    if (authHeader?.toLowerCase().startsWith("basic ")) {
        try {
            const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8")
            const idx = decoded.indexOf(":")
            if (idx > 0) {
                return {
                    clientId: decodeURIComponent(decoded.slice(0, idx)),
                    clientSecret: decodeURIComponent(decoded.slice(idx + 1)),
                }
            }
        } catch {
            // Fall through to body
        }
    }
    return {
        clientId: body.client_id ?? null,
        clientSecret: body.client_secret ?? null,
    }
}

function filterClaimsByScopes(claims: OidcUserClaims, scopes: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = { sub: claims.sub }
    if (scopes.includes("profile")) {
        out.preferred_username = claims.preferred_username
        if (claims.name) out.name = claims.name
        if (claims.picture) out.picture = claims.picture
    }
    if (scopes.includes("email") && claims.email) {
        out.email = claims.email
        out.email_verified = Boolean(claims.email_verified)
    }
    if (scopes.includes("roles")) {
        out.roles = claims.roles ?? []
        out.permissions = claims.permissions ?? []
    }
    return out
}

function serializeClient(c: OAuthClientRecord) {
    return {
        id: c.id,
        clientId: c.clientId,
        name: c.name,
        description: c.description,
        logoUri: c.logoUri,
        redirectUris: [...c.redirectUris],
        postLogoutRedirectUris: [...c.postLogoutRedirectUris],
        grantTypes: [...c.grantTypes],
        allowedScopes: [...c.allowedScopes],
        isPublic: c.isPublic,
        isFirstParty: c.isFirstParty,
        createdAt: c.createdAt.toISOString(),
        updatedAt: c.updatedAt.toISOString(),
    }
}

function filterAllowedScopes(requested: string[], client: OAuthClientRecord): string[] {
    if (client.allowedScopes.length === 0) return requested
    return requested.filter((s) => client.allowedScopes.includes(s) || client.allowedScopes.includes("*"))
}

export function eleuthiaOidc(options: EleuthiaOidcOptions) {
    const aot = inAotBuild()
    const issuer = options.issuer.replace(/\/$/, "")
    const oauthPrefix = (options.oauthPrefix ?? "/oauth").replace(/\/$/, "")
    const tokenConfig = createTokenConfig({
        namespace: options.namespace ?? options.tokens?.namespace,
        ...options.tokens,
    })
    const accessTtlSeconds = options.accessTtlSeconds ?? 900
    const idTokenTtlSeconds = options.idTokenTtlSeconds ?? 3600
    const refreshTtlSeconds = options.refreshTtlSeconds ?? 2_592_000
    const supportedScopes = [...(options.supportedScopes ?? [...DEFAULT_SCOPES, "roles"])]
    const exposeJwks = options.exposeJwksEndpoint ?? !options.keyManager

    const keyManager =
        options.keyManager ??
        (() => {
            if (!options.adapter.signingKeys || !options.encryptionKey) {
                throw new Error(
                    "eleuthiaOidc requires either `keyManager` or both `adapter.signingKeys` and `encryptionKey`",
                )
            }
            return new SigningKeyManager({
                storage: options.adapter.signingKeys,
                encryptionKey: options.encryptionKey,
                primaryAlg: "ES256",
                supportedAlgs: ["ES256", "EdDSA"],
            })
        })()

    const store = new EphemeralStore(aot ? null : options.redis, `${tokenConfig.namespace}:oidc:`)

    function buildDiscoveryMetadata() {
        return {
            issuer,
            authorization_endpoint: `${issuer}${oauthPrefix}/authorize`,
            token_endpoint: `${issuer}${oauthPrefix}/token`,
            userinfo_endpoint: `${issuer}${oauthPrefix}/userinfo`,
            revocation_endpoint: `${issuer}${oauthPrefix}/revoke`,
            introspection_endpoint: `${issuer}${oauthPrefix}/introspect`,
            device_authorization_endpoint: `${issuer}${oauthPrefix}/device`,
            end_session_endpoint: `${issuer}${oauthPrefix}/end_session`,
            jwks_uri: `${issuer}/.well-known/jwks.json`,
            response_types_supported: ["code"],
            subject_types_supported: ["public"],
            id_token_signing_alg_values_supported: ["ES256", "EdDSA"],
            scopes_supported: supportedScopes,
            token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
            grant_types_supported: [
                "authorization_code",
                "refresh_token",
                "urn:ietf:params:oauth:grant-type:device_code",
                "client_credentials",
            ],
            code_challenge_methods_supported: ["S256"],
            claims_supported: [
                "sub",
                "iss",
                "aud",
                "exp",
                "iat",
                "auth_time",
                "nonce",
                "at_hash",
                "amr",
                "preferred_username",
                "name",
                "picture",
                "email",
                "email_verified",
                "roles",
                "permissions",
            ],
        }
    }

    async function verifyClientSecret(
        client: OAuthClientRecord,
        secret: string | null,
    ): Promise<boolean> {
        if (client.isPublic) return true
        if (!secret || !client.clientSecretHash) return false
        return verifySecret(secret, client.clientSecretHash)
    }

    async function issueAuthorizationCode(params: {
        clientId: string
        userId: string
        redirectUri: string
        scopes: string[]
        codeChallenge?: string | null
        codeChallengeMethod?: string | null
        nonce?: string | null
        sessionId?: string | null
        authTime?: number
        amr?: string[]
    }): Promise<string> {
        const code = generateRandomToken(32)
        const record: StoredAuthCode = {
            clientId: params.clientId,
            userId: params.userId,
            redirectUri: params.redirectUri,
            scopes: params.scopes,
            codeChallenge: params.codeChallenge ?? null,
            codeChallengeMethod: params.codeChallengeMethod ?? null,
            nonce: params.nonce ?? null,
            sessionId: params.sessionId ?? null,
            authTime: params.authTime ?? Math.floor(Date.now() / 1000),
            amr: params.amr ?? [],
        }
        await store.setJson(`code:${sha256Hex(code)}`, record, AUTH_CODE_TTL_SECONDS)
        return code
    }

    async function issueOAuthTokens(params: {
        client: OAuthClientRecord
        userId: string
        scopes: string[]
        nonce?: string | null
        sessionId?: string | null
        authTime?: number
        amr?: string[]
        familyId?: string
    }) {
        const nowSeconds = Math.floor(Date.now() / 1000)
        const claims = await options.adapter.getUserClaims(params.userId, params.client.clientId)
        if (!claims) return null

        const accessClaims: AccessTokenClaims = {
            iss: issuer,
            sub: claims.sub,
            aud: params.client.clientId,
            cid: params.client.clientId,
            ...(params.sessionId ? { sid: params.sessionId } : {}),
            ...(typeof claims.securityVersion === "number" ? { ver: claims.securityVersion } : {}),
            ...(params.amr?.length ? { amr: params.amr } : {}),
            ...(params.authTime ? { auth_time: params.authTime } : {}),
            scope: params.scopes.join(" "),
            preferred_username: claims.preferred_username,
            ...(claims.email ? { email: claims.email, email_verified: Boolean(claims.email_verified) } : {}),
            ...(claims.name ? { name: claims.name } : {}),
            ...(claims.picture ? { picture: claims.picture } : {}),
            ...(params.scopes.includes("roles") ? { roles: claims.roles ?? [], permissions: claims.permissions ?? [] } : {}),
            jti: generateHexId(12),
            iat: nowSeconds,
            exp: nowSeconds + accessTtlSeconds,
            typ: "at+jwt",
        }

        const rawAccessJwt = await keyManager.signToken(accessClaims, { typ: "JWT" })
        const accessToken = formatAccessToken(rawAccessJwt, tokenConfig)

        let idToken: string | undefined
        if (params.scopes.includes("openid")) {
            const activeKey = await keyManager.getActiveKey()
            const idClaims: Record<string, unknown> = {
                iss: issuer,
                sub: claims.sub,
                aud: params.client.clientId,
                iat: nowSeconds,
                exp: nowSeconds + idTokenTtlSeconds,
                auth_time: params.authTime ?? nowSeconds,
                at_hash: computeAccessTokenHashClaim(accessToken, activeKey.alg),
                ...(params.nonce ? { nonce: params.nonce } : {}),
                ...(params.amr?.length ? { amr: params.amr } : {}),
                ...filterClaimsByScopes(claims, params.scopes),
            }
            // Standard OIDC id_token is ALWAYS an unprefixed 3-part JWT (eyJ...)
            idToken = await keyManager.signToken(idClaims, { typ: "JWT" })
        }

        let refreshToken: string | undefined
        if (params.scopes.includes("offline_access") || params.client.grantTypes.includes("refresh_token")) {
            refreshToken = generateRefreshToken(tokenConfig)
            await options.adapter.createRefreshToken({
                id: generateHexId(),
                familyId: params.familyId ?? generateHexId(),
                tokenHash: sha256Hex(refreshToken),
                clientId: params.client.clientId,
                userId: params.userId,
                scopes: params.scopes,
                sessionId: params.sessionId ?? null,
                expiresAt: new Date((nowSeconds + refreshTtlSeconds) * 1000),
                revokedAt: null,
                replacedByHash: null,
            })
        }

        return {
            token_type: "Bearer",
            access_token: accessToken,
            expires_in: accessTtlSeconds,
            scope: params.scopes.join(" "),
            ...(refreshToken ? { refresh_token: refreshToken } : {}),
            ...(idToken ? { id_token: idToken } : {}),
        }
    }

    async function resolveBearerToken(request: Request): Promise<Record<string, unknown> | null> {
        const token = extractBearerOrApiKey(request.headers)
        if (!token) return null
        const { rawJwt } = stripAccessTokenPrefix(token, tokenConfig)
        const verified = await keyManager.verifyToken(rawJwt, { issuer })
        return verified?.payload ?? null
    }

    const jwksRoute = exposeJwks
        ? new Elysia({ name: "eleuthia-oidc-jwks", prefix: "/.well-known" })
              .use(authGuardPlugin)
              .model(oidcModels)
              .get(
                  "/jwks.json",
                  {
                      public: true,
                      response: {
                          200: "Oidc.Jwks",
                      },
                      detail: { summary: "JSON Web Key Set", tags: ["OIDC"] },
                  },
                  () => keyManager.getJwks(),
              )
        : new Elysia({ name: "eleuthia-oidc-jwks-disabled" })

    const wellKnown = new Elysia({ name: "eleuthia-oidc-well-known", prefix: "/.well-known" })
        .use(authGuardPlugin)
        .model(oidcModels)
        .get(
            "/openid-configuration",
            {
                public: true,
                response: {
                    200: "Oidc.DiscoveryMetadata",
                },
                detail: { summary: "OpenID Connect Discovery Metadata", tags: ["OIDC"] },
            },
            () => buildDiscoveryMetadata(),
        )
        .get(
            "/oauth-authorization-server",
            {
                public: true,
                response: {
                    200: "Oidc.DiscoveryMetadata",
                },
                detail: { summary: "OAuth 2.0 Authorization Server Metadata", tags: ["OIDC"] },
            },
            () => buildDiscoveryMetadata(),
        )

    const oauthRoutes = new Elysia({ name: "eleuthia-oidc-oauth", prefix: oauthPrefix })
        .use(authGuardPlugin)
        .model(oidcModels)
        .get(
            "/authorize",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                query: "Oidc.AuthorizeGet.Query",
                response: {
                    302: t.Unknown(),
                    400: "Oidc.Error",
                },
                detail: { summary: "OAuth 2.1 / OIDC Authorization endpoint", tags: ["OIDC"] },
            },
            async ({ query, request, redirect, status }) => {
                const client = await options.adapter.findClientByClientId(query.client_id)
                if (!client) return status(400, { error: "invalid_client", error_description: "Unknown client_id" })
                if (!client.redirectUris.includes(query.redirect_uri)) {
                    return status(400, { error: "invalid_request", error_description: "Invalid redirect_uri" })
                }

                if (query.response_type !== "code") {
                    return redirect(
                        appendQuery(query.redirect_uri, {
                            error: "unsupported_response_type",
                            state: query.state,
                        }),
                        302,
                    )
                }

                // OAuth 2.1 PKCE enforcement: public clients MUST use S256; `plain` is rejected
                if (query.code_challenge_method && query.code_challenge_method !== "S256") {
                    return redirect(
                        appendQuery(query.redirect_uri, {
                            error: "invalid_request",
                            error_description: "Only S256 PKCE code_challenge_method is supported",
                            state: query.state,
                        }),
                        302,
                    )
                }
                if (client.isPublic && !query.code_challenge) {
                    return redirect(
                        appendQuery(query.redirect_uri, {
                            error: "invalid_request",
                            error_description: "PKCE code_challenge (S256) is required for public clients",
                            state: query.state,
                        }),
                        302,
                    )
                }

                const requestedScopes = parseScopeString(query.scope ?? "openid profile email")
                const scopes = filterAllowedScopes(requestedScopes, client)
                if (scopes.length === 0) {
                    return redirect(
                        appendQuery(query.redirect_uri, {
                            error: "invalid_scope",
                            state: query.state,
                        }),
                        302,
                    )
                }

                const session = getRequestAuthSession(request)
                const isInteractive = Boolean(session?.valid && session.user && session.kind !== "apiKey")

                if (!isInteractive || query.prompt === "login") {
                    if (query.prompt === "none") {
                        return redirect(
                            appendQuery(query.redirect_uri, { error: "login_required", state: query.state }),
                            302,
                        )
                    }
                    const returnTo = `${issuer}${oauthPrefix}/authorize${new URL(request.url).search}`
                    return redirect(appendQuery(options.loginUrl, { redirect: returnTo }), 302)
                }

                const userId = session!.user!.id
                const existingConsent = await options.adapter.findConsent(userId, client.clientId)
                const hasAllConsent =
                    existingConsent && scopes.every((s) => existingConsent.scopes.includes(s))

                // First-party apps & already-consented scopes skip the consent screen
                if ((client.isFirstParty || hasAllConsent) && query.prompt !== "consent") {
                    const code = await issueAuthorizationCode({
                        clientId: client.clientId,
                        userId,
                        redirectUri: query.redirect_uri,
                        scopes,
                        codeChallenge: query.code_challenge ?? null,
                        codeChallengeMethod: query.code_challenge ? "S256" : null,
                        nonce: query.nonce ?? null,
                        sessionId: session!.sessionId,
                        authTime: session!.authTime ?? Math.floor(Date.now() / 1000),
                        amr: session!.amr,
                    })
                    return redirect(
                        appendQuery(query.redirect_uri, { code, state: query.state }),
                        302,
                    )
                }

                if (query.prompt === "none") {
                    return redirect(
                        appendQuery(query.redirect_uri, { error: "consent_required", state: query.state }),
                        302,
                    )
                }

                const requestId = generateRandomToken(24)
                const consentReq: StoredConsentRequest = {
                    requestId,
                    clientId: client.clientId,
                    clientName: client.name,
                    redirectUri: query.redirect_uri,
                    scopes,
                    state: query.state,
                    nonce: query.nonce,
                    codeChallenge: query.code_challenge,
                    codeChallengeMethod: query.code_challenge ? "S256" : undefined,
                    userId,
                    sessionId: session!.sessionId,
                    amr: session!.amr,
                }
                await store.setJson(`consent:${requestId}`, consentReq, CONSENT_REQUEST_TTL_SECONDS)
                return redirect(appendQuery(options.consentUrl, { request_id: requestId }), 302)
            },
        )
        .get(
            "/authorize/details",
            {
                interactive: true,
                headers: "Oidc.AuthHeaders",
                query: "Oidc.AuthorizeDetailsGet.Query",
                response: {
                    200: "Oidc.AuthorizeDetailsGet.Response",
                    401: "Oidc.Error",
                    403: "Oidc.Error",
                    404: "Oidc.Error",
                },
                detail: { summary: "Get pending OAuth consent request details", tags: ["OIDC"] },
            },
            async ({ query, request, status }) => {
                const session = getRequestAuthSession(request)!
                const req = await store.getJson<StoredConsentRequest>(`consent:${query.request_id}`)
                if (!req || req.userId !== session.user!.id) {
                    return status(404, { error: "Authorization request not found or expired" })
                }
                return {
                    requestId: req.requestId,
                    clientId: req.clientId,
                    clientName: req.clientName,
                    scopes: req.scopes,
                    redirectUri: req.redirectUri,
                }
            },
        )
        .post(
            "/authorize/decision",
            {
                interactive: true,
                headers: "Oidc.AuthHeaders",
                body: "Oidc.AuthorizeDecisionPost.Body",
                response: {
                    200: "Oidc.AuthorizeDecisionPost.Response",
                    401: "Oidc.Error",
                    403: "Oidc.Error",
                    404: "Oidc.Error",
                },
                detail: { summary: "Approve or deny an OAuth consent request", tags: ["OIDC"] },
            },
            async ({ body, request, status }) => {
                const session = getRequestAuthSession(request)!
                const req = await store.getDelJson<StoredConsentRequest>(`consent:${body.requestId}`)
                if (!req || req.userId !== session.user!.id) {
                    return status(404, { error: "Authorization request not found or expired" })
                }
                if (!body.approve) {
                    return {
                        redirectTo: appendQuery(req.redirectUri, {
                            error: "access_denied",
                            state: req.state,
                        }),
                    }
                }

                await options.adapter.upsertConsent(req.userId, req.clientId, req.scopes)
                const code = await issueAuthorizationCode({
                    clientId: req.clientId,
                    userId: req.userId,
                    redirectUri: req.redirectUri,
                    scopes: req.scopes,
                    codeChallenge: req.codeChallenge ?? null,
                    codeChallengeMethod: req.codeChallengeMethod ?? null,
                    nonce: req.nonce ?? null,
                    sessionId: req.sessionId,
                    authTime: session.authTime ?? Math.floor(Date.now() / 1000),
                    amr: req.amr,
                })
                return {
                    redirectTo: appendQuery(req.redirectUri, { code, state: req.state }),
                }
            },
        )
        .post(
            "/token",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                body: "Oidc.TokenPost.Body",
                response: {
                    200: "Oidc.TokenPost.Response",
                    400: "Oidc.Error",
                    401: "Oidc.Error",
                },
                detail: { summary: "OAuth 2.1 / OIDC Token endpoint", tags: ["OIDC"] },
            },
            async ({ body, request, status }) => {
                const { clientId, clientSecret } = extractClientAuth(request.headers, body)
                if (!clientId) {
                    return status(401, { error: "invalid_client", error_description: "Missing client_id" })
                }
                const client = await options.adapter.findClientByClientId(clientId)
                if (!client || !(await verifyClientSecret(client, clientSecret))) {
                    return status(401, { error: "invalid_client", error_description: "Invalid client credentials" })
                }

                if (body.grant_type === "authorization_code") {
                    if (!body.code || !body.redirect_uri) {
                        return status(400, { error: "invalid_request", error_description: "Missing code or redirect_uri" })
                    }
                    // Atomic single-use consume
                    const codeRow = await store.getDelJson<StoredAuthCode>(`code:${sha256Hex(body.code)}`)
                    if (!codeRow || codeRow.clientId !== client.clientId || codeRow.redirectUri !== body.redirect_uri) {
                        return status(400, { error: "invalid_grant", error_description: "Invalid or expired authorization code" })
                    }
                    if (codeRow.codeChallenge || client.isPublic) {
                        if (!body.code_verifier || !codeRow.codeChallenge) {
                            return status(400, { error: "invalid_grant", error_description: "Missing PKCE code_verifier" })
                        }
                        const computed = sha256Base64Url(body.code_verifier)
                        if (!safeEqual(computed, codeRow.codeChallenge)) {
                            return status(400, { error: "invalid_grant", error_description: "Invalid PKCE code_verifier" })
                        }
                    }
                    const tokens = await issueOAuthTokens({
                        client,
                        userId: codeRow.userId,
                        scopes: codeRow.scopes,
                        nonce: codeRow.nonce,
                        sessionId: codeRow.sessionId,
                        authTime: codeRow.authTime,
                        amr: codeRow.amr,
                    })
                    if (!tokens) return status(400, { error: "invalid_grant", error_description: "User not found" })
                    return tokens
                }

                if (body.grant_type === "refresh_token") {
                    if (!body.refresh_token) {
                        return status(400, { error: "invalid_request", error_description: "Missing refresh_token" })
                    }
                    const hash = sha256Hex(body.refresh_token)
                    const existing = await options.adapter.findRefreshTokenByHash(hash)
                    if (!existing || existing.clientId !== client.clientId) {
                        return status(400, { error: "invalid_grant", error_description: "Invalid refresh_token" })
                    }
                    if (existing.revokedAt) {
                        await options.adapter.revokeRefreshTokenFamily(existing.familyId, new Date())
                        return status(400, { error: "invalid_grant", error_description: "Refresh token reuse detected" })
                    }
                    if (existing.expiresAt.getTime() <= Date.now()) {
                        await options.adapter.revokeRefreshToken(existing.id, new Date())
                        return status(400, { error: "invalid_grant", error_description: "Refresh token expired" })
                    }

                    const tokens = await issueOAuthTokens({
                        client,
                        userId: existing.userId,
                        scopes: existing.scopes,
                        sessionId: existing.sessionId,
                        familyId: existing.familyId,
                    })
                    if (!tokens) return status(400, { error: "invalid_grant", error_description: "User not found" })
                    await options.adapter.revokeRefreshToken(
                        existing.id,
                        new Date(),
                        tokens.refresh_token ? sha256Hex(tokens.refresh_token) : null,
                    )
                    return tokens
                }

                if (body.grant_type === "urn:ietf:params:oauth:grant-type:device_code") {
                    if (!body.device_code) {
                        return status(400, { error: "invalid_request", error_description: "Missing device_code" })
                    }
                    const deviceKey = `device:code:${sha256Hex(body.device_code)}`
                    const grant = await store.getJson<StoredDeviceGrant>(deviceKey)
                    if (!grant || grant.clientId !== client.clientId || new Date(grant.expiresAt).getTime() <= Date.now()) {
                        return status(400, { error: "expired_token", error_description: "Device code expired or invalid" })
                    }
                    if (grant.status === "denied") {
                        await store.del(deviceKey)
                        return status(400, { error: "access_denied", error_description: "User denied authorization" })
                    }
                    if (grant.status === "pending" || !grant.userId) {
                        return status(400, { error: "authorization_pending", error_description: "Authorization pending" })
                    }
                    const consumed = await store.getDelJson<StoredDeviceGrant>(deviceKey)
                    if (!consumed || !consumed.userId) {
                        return status(400, { error: "expired_token", error_description: "Device code already consumed" })
                    }
                    await store.del(`device:user:${consumed.normalizedUserCode}`)
                    const tokens = await issueOAuthTokens({
                        client,
                        userId: consumed.userId,
                        scopes: consumed.scopes,
                        sessionId: consumed.sessionId,
                        amr: ["device_code"],
                    })
                    if (!tokens) return status(400, { error: "invalid_grant", error_description: "User not found" })
                    return tokens
                }

                if (body.grant_type === "client_credentials") {
                    if (client.isPublic) {
                        return status(400, { error: "unauthorized_client", error_description: "Public clients cannot use client_credentials" })
                    }
                    if (!client.grantTypes.includes("client_credentials")) {
                        return status(400, { error: "unauthorized_client", error_description: "Grant type not allowed for client" })
                    }
                    const scopes = filterAllowedScopes(parseScopeString(body.scope), client)
                    const nowSeconds = Math.floor(Date.now() / 1000)
                    const rawJwt = await keyManager.signToken({
                        iss: issuer,
                        sub: client.clientId,
                        cid: client.clientId,
                        scope: scopes.join(" "),
                        jti: generateHexId(12),
                        iat: nowSeconds,
                        exp: nowSeconds + accessTtlSeconds,
                        typ: "at+jwt",
                    })
                    return {
                        token_type: "Bearer",
                        access_token: formatAccessToken(rawJwt, tokenConfig),
                        expires_in: accessTtlSeconds,
                        scope: scopes.join(" "),
                    }
                }

                return status(400, { error: "unsupported_grant_type" })
            },
        )
        .post(
            "/device",
            {
                public: true,
                body: "Oidc.DevicePost.Body",
                response: {
                    200: "Oidc.DevicePost.Response",
                    400: "Oidc.Error",
                },
                detail: { summary: "RFC 8628 Device Authorization Endpoint", tags: ["OIDC"] },
            },
            async ({ body, status }) => {
                const client = await options.adapter.findClientByClientId(body.client_id)
                if (!client) return status(400, { error: "invalid_client" })
                const scopes = filterAllowedScopes(
                    parseScopeString(body.scope ?? "openid profile email offline_access"),
                    client,
                )
                const deviceCode = generateRandomToken(32)
                const userCode = generatePairingCode()
                const normalizedUserCode = normalizePairingCode(userCode)
                const expiresAt = new Date(Date.now() + DEVICE_CODE_TTL_SECONDS * 1000).toISOString()

                const grant: StoredDeviceGrant = {
                    deviceCode,
                    userCode,
                    normalizedUserCode,
                    clientId: client.clientId,
                    scopes,
                    status: "pending",
                    userId: null,
                    sessionId: null,
                    expiresAt,
                    lastPolledAt: 0,
                }
                const deviceHash = sha256Hex(deviceCode)
                await Promise.all([
                    store.setJson(`device:code:${deviceHash}`, grant, DEVICE_CODE_TTL_SECONDS),
                    store.setString(`device:user:${normalizedUserCode}`, deviceHash, DEVICE_CODE_TTL_SECONDS),
                ])

                const verificationUri = options.deviceVerificationUrl ?? `${options.consentUrl}/device`
                return {
                    device_code: deviceCode,
                    user_code: userCode,
                    verification_uri: verificationUri,
                    verification_uri_complete: appendQuery(verificationUri, { user_code: userCode }),
                    expires_in: DEVICE_CODE_TTL_SECONDS,
                    interval: DEVICE_POLL_INTERVAL_SECONDS,
                }
            },
        )
        .post(
            "/device/approve",
            {
                interactive: true,
                headers: "Oidc.AuthHeaders",
                body: "Oidc.DeviceApprovePost.Body",
                response: {
                    200: "Oidc.DeviceApprovePost.Response",
                    401: "Oidc.Error",
                    403: "Oidc.Error",
                    404: "Oidc.Error",
                },
                detail: { summary: "Approve or deny an RFC 8628 device authorization code", tags: ["OIDC"] },
            },
            async ({ body, request, status }) => {
                const session = getRequestAuthSession(request)!
                const normalized = normalizePairingCode(body.userCode)
                const deviceHash = await store.getString(`device:user:${normalized}`)
                if (!deviceHash) return status(404, { error: "Invalid or expired user code" })

                const grant = await store.getJson<StoredDeviceGrant>(`device:code:${deviceHash}`)
                if (!grant) return status(404, { error: "Invalid or expired user code" })
                const remaining = Math.floor((new Date(grant.expiresAt).getTime() - Date.now()) / 1000)
                if (remaining <= 0) return status(404, { error: "Device code expired" })

                const updated: StoredDeviceGrant = {
                    ...grant,
                    status: body.approve ? "approved" : "denied",
                    userId: body.approve ? session.user!.id : null,
                    sessionId: body.approve ? session.sessionId : null,
                }
                await store.setJson(`device:code:${deviceHash}`, updated, Math.max(30, remaining))
                return { ok: true, status: updated.status as "approved" | "denied" }
            },
        )
        .get(
            "/userinfo",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                response: {
                    200: "Oidc.Userinfo.Response",
                    401: "Oidc.Error",
                },
                detail: { summary: "OIDC UserInfo endpoint (GET)", tags: ["OIDC"] },
            },
            async ({ request, status }) => {
                const payload = await resolveBearerToken(request)
                if (!payload || typeof payload.sub !== "string") {
                    return status(401, { error: "invalid_token" })
                }
                const scopes = parseScopeString(typeof payload.scope === "string" ? payload.scope : "openid")
                const clientId = typeof payload.cid === "string" ? payload.cid : ""
                const claims = await options.adapter.getUserClaims(payload.sub, clientId)
                if (!claims) return status(401, { error: "invalid_token" })
                return filterClaimsByScopes(claims, scopes)
            },
        )
        .post(
            "/userinfo",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                response: {
                    200: "Oidc.Userinfo.Response",
                    401: "Oidc.Error",
                },
                detail: { summary: "OIDC UserInfo endpoint (POST)", tags: ["OIDC"] },
            },
            async ({ request, status }) => {
                const payload = await resolveBearerToken(request)
                if (!payload || typeof payload.sub !== "string") {
                    return status(401, { error: "invalid_token" })
                }
                const scopes = parseScopeString(typeof payload.scope === "string" ? payload.scope : "openid")
                const clientId = typeof payload.cid === "string" ? payload.cid : ""
                const claims = await options.adapter.getUserClaims(payload.sub, clientId)
                if (!claims) return status(401, { error: "invalid_token" })
                return filterClaimsByScopes(claims, scopes)
            },
        )
        .post(
            "/revoke",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                body: "Oidc.RevokePost.Body",
                response: {
                    200: "Oidc.Ok",
                },
                detail: { summary: "RFC 7009 Token Revocation endpoint", tags: ["OIDC"] },
            },
            async ({ body }) => {
                if (body.token.startsWith(tokenConfig.refreshPrefix)) {
                    const row = await options.adapter.findRefreshTokenByHash(sha256Hex(body.token))
                    if (row && !row.revokedAt) {
                        await options.adapter.revokeRefreshToken(row.id, new Date())
                    }
                }
                return { ok: true }
            },
        )
        .post(
            "/introspect",
            {
                public: true,
                headers: "Oidc.AuthHeaders",
                body: "Oidc.IntrospectPost.Body",
                response: {
                    200: "Oidc.IntrospectPost.Response",
                    401: "Oidc.Error",
                },
                detail: { summary: "RFC 7662 Token Introspection endpoint", tags: ["OIDC"] },
            },
            async ({ body, request, status }) => {
                const { clientId, clientSecret } = extractClientAuth(request.headers, body)
                if (!clientId) return status(401, { error: "invalid_client" })
                const client = await options.adapter.findClientByClientId(clientId)
                if (!client || !(await verifyClientSecret(client, clientSecret))) {
                    return status(401, { error: "invalid_client" })
                }

                if (body.token.startsWith(tokenConfig.refreshPrefix)) {
                    const row = await options.adapter.findRefreshTokenByHash(sha256Hex(body.token))
                    if (!row || row.revokedAt || row.expiresAt.getTime() <= Date.now()) {
                        return { active: false }
                    }
                    return {
                        active: true,
                        token_type: "refresh_token",
                        sub: row.userId,
                        client_id: row.clientId,
                        scope: row.scopes.join(" "),
                        exp: Math.floor(row.expiresAt.getTime() / 1000),
                    }
                }

                const { rawJwt } = stripAccessTokenPrefix(body.token, tokenConfig)
                const verified = await keyManager.verifyToken(rawJwt, { issuer })
                if (!verified) return { active: false }
                return {
                    active: true,
                    token_type: "Bearer",
                    ...verified.payload,
                }
            },
        )
        .get(
            "/end_session",
            {
                public: true,
                query: "Oidc.EndSessionGet.Query",
                response: {
                    302: t.Unknown(),
                },
                detail: { summary: "OIDC RP-Initiated Logout endpoint", tags: ["OIDC"] },
            },
            async ({ query, redirect }) => {
                if (query.post_logout_redirect_uri && query.client_id) {
                    const client = await options.adapter.findClientByClientId(query.client_id)
                    if (client?.postLogoutRedirectUris.includes(query.post_logout_redirect_uri)) {
                        return redirect(
                            appendQuery(query.post_logout_redirect_uri, { state: query.state }),
                            302,
                        )
                    }
                }
                return redirect(options.loginUrl, 302)
            },
        )

    const clientRoutes =
        options.enableClientManagementRoutes !== false
            ? new Elysia({ name: "eleuthia-oidc-clients", prefix: `${oauthPrefix}/clients` })
                  .use(authGuardPlugin)
                  .model(oidcModels)
                  .get(
                      "/",
                      {
                          interactive: true,
                          headers: "Oidc.AuthHeaders",
                          response: {
                              200: "OidcClients.Get.Response",
                              401: "Oidc.Error",
                              403: "Oidc.Error",
                          },
                          detail: { summary: "List owned OAuth clients", tags: ["OIDC Clients"] },
                      },
                      async ({ request }) => {
                          const session = getRequestAuthSession(request)!
                          const clients = await options.adapter.listClientsByOwner(session.user!.id)
                          return { clients: clients.map(serializeClient) }
                      },
                  )
                  .post(
                      "/",
                      {
                          interactive: true,
                          headers: "Oidc.AuthHeaders",
                          body: "OidcClients.Post.Body",
                          response: {
                              201: "OidcClients.Post.Response",
                              401: "Oidc.Error",
                              403: "Oidc.Error",
                          },
                          detail: { summary: "Register an OAuth/OIDC client", tags: ["OIDC Clients"] },
                      },
                      async ({ body, request, status }) => {
                          const session = getRequestAuthSession(request)!
                          const isPublic = body.isPublic ?? false
                          const clientId = generateHexId(16)
                          const rawSecret = isPublic ? null : generateRandomToken(32)
                          const created = await options.adapter.createClient({
                              id: generateHexId(),
                              clientId,
                              clientSecretHash: rawSecret ? await hashSecret(rawSecret) : null,
                              name: body.name.trim(),
                              description: body.description?.trim() || null,
                              logoUri: body.logoUri?.trim() || null,
                              redirectUris: body.redirectUris,
                              postLogoutRedirectUris: body.postLogoutRedirectUris ?? [],
                              grantTypes: body.grantTypes ?? ["authorization_code", "refresh_token"],
                              allowedScopes: body.allowedScopes ?? supportedScopes,
                              isPublic,
                              isFirstParty: body.isFirstParty ?? false,
                              ownerId: session.user!.id,
                          })
                          return status(201, {
                              client: serializeClient(created),
                              clientSecret: rawSecret,
                          })
                      },
                  )
                  .patch(
                      "/:clientId",
                      {
                          interactive: true,
                          headers: "Oidc.AuthHeaders",
                          params: "OidcClients.ByClientId.Params",
                          body: "OidcClients.ByClientIdPatch.Body",
                          response: {
                              200: "OidcClients.ByClientIdPatch.Response",
                              401: "Oidc.Error",
                              403: "Oidc.Error",
                              404: "Oidc.Error",
                          },
                          detail: { summary: "Update an OAuth/OIDC client", tags: ["OIDC Clients"] },
                      },
                      async ({ params, body, request, status }) => {
                          const session = getRequestAuthSession(request)!
                          const existing = await options.adapter.findClientByClientId(params.clientId)
                          if (!existing || existing.ownerId !== session.user!.id) {
                              return status(404, { error: "OAuth client not found" })
                          }
                          const updated = await options.adapter.updateClient(params.clientId, body)
                          if (!updated) return status(404, { error: "OAuth client not found" })
                          return { client: serializeClient(updated) }
                      },
                  )
                  .delete(
                      "/:clientId",
                      {
                          interactive: true,
                          headers: "Oidc.AuthHeaders",
                          params: "OidcClients.ByClientId.Params",
                          response: {
                              200: "Oidc.Ok",
                              401: "Oidc.Error",
                              403: "Oidc.Error",
                              404: "Oidc.Error",
                          },
                          detail: { summary: "Delete an OAuth/OIDC client", tags: ["OIDC Clients"] },
                      },
                      async ({ params, request, status }) => {
                          const session = getRequestAuthSession(request)!
                          const existing = await options.adapter.findClientByClientId(params.clientId)
                          if (!existing || existing.ownerId !== session.user!.id) {
                              return status(404, { error: "OAuth client not found" })
                          }
                          await options.adapter.deleteClient(params.clientId)
                          return { ok: true }
                      },
                  )
            : new Elysia({ name: "eleuthia-oidc-clients-disabled" })

    return new Elysia({ name: "eleuthia-oidc-provider", seed: `${issuer}:${tokenConfig.namespace}` })
        .use(authGuardPlugin)
        .model(oidcModels)
        .use(wellKnown)
        .use(jwksRoute)
        .use(oauthRoutes)
        .use(clientRoutes)
}
