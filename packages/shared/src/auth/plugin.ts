import { Elysia, inAotBuild } from "elysia"
import type { RedisClient } from "bun"
import type { Logger } from "@logtape/logtape"
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server"
import {
    authGuardPlugin,
    buildRbacModelSchemas,
    createTokenConfig,
    EphemeralStore,
    getRequestAuthSession,
    SigningKeyManager,
    type AuthSession,
    type ClientType,
    type DiscoveryLike,
    type PermissionDefinition,
    type RoleDefinition,
    type SigningAlgorithm,
    type TokenPrefixConfig,
} from "../auth-core/index.ts"
import { SessionRevocationCache, type LocalAuthProvider } from "../session/index.ts"
import {
    toSessionUser,
    type AuthEmailSender,
    type AuthStorageAdapter,
} from "./adapter.ts"
import { clearAuthCookies, setAuthCookies, type CookieBag } from "./cookies.ts"
import { authModels } from "./models.ts"
import { createApiKeysService } from "./services/api-keys.service.ts"
import {
    createAuthService,
    type ClientMeta,
    type IssuedTokensResult,
} from "./services/auth.service.ts"
import { createMfaService } from "./services/mfa.service.ts"
import { createPasskeysService } from "./services/passkeys.service.ts"
import { createQuickConnectService } from "./services/quick-connect.service.ts"
import { createRolesService } from "./services/roles.service.ts"
import { createSmtpEmailSender, type SmtpConfig } from "./smtp.ts"

export const PERMISSION_MANAGE_ROLES = "eleuthia.roles.manage"

export const BUILT_IN_PERMISSIONS: ReadonlyArray<{ id: string; description: string }> = [
    {
        id: PERMISSION_MANAGE_ROLES,
        description: "List, create, update, delete, sync, and assign roles and permissions",
    },
]

export interface EleuthiaAuthOptions {
    /** App ID of this provider (default: "eleuthia"). */
    appId?: string
    /** Token prefix / cookie namespace (default: "eleuthia"). */
    namespace?: string
    tokens?: Partial<TokenPrefixConfig>
    /** Public issuer URL embedded in `iss` claims (e.g. `https://eleuthia.nl.com`). */
    issuer: string
    /** Root domain for shared access cookie (`Domain=.nl.com`) and WebAuthn `rpID`. */
    baseDomain: string
    /** 64-char hex key or >=32-char secret (HKDF-SHA256 derived) for AES-256-GCM at-rest encryption. */
    encryptionKey: string
    /** Display name for TOTP issuer and WebAuthn `rpName`. Default: "Eleuthia". */
    rpName?: string
    /** Allowed WebAuthn origins in addition to `*.${baseDomain}` and `localhost`. */
    allowedWebAuthnOrigins?: readonly string[]
    /** Optional QR URL base for Quick Connect (e.g. `https://eleuthia.nl.com/quick-connect`). */
    quickConnectQrBaseUrl?: string
    /** Database adapter. */
    adapter: AuthStorageAdapter
    /** Optional Redis client (falls back to in-memory TTL store when omitted). */
    redis?: RedisClient | null
    /** Optional peer discovery instance for P2P revocation & internal endpoints. */
    discovery?: DiscoveryLike | null
    /** Optional SMTP config or custom email sender for Email 2FA. */
    smtp?: SmtpConfig
    emailSender?: AuthEmailSender
    /** Production flag controlling `Secure` cookies. */
    isProd?: boolean
    /** Access JWT lifetime in seconds. Default: 900 (15m). */
    accessTtlSeconds?: number
    /** Refresh token lifetime in seconds. Default: 2_592_000 (30d). */
    refreshTtlSeconds?: number
    /** Refresh token lifetime for TV clients in seconds. Default: 15_552_000 (180d). */
    tvRefreshTtlSeconds?: number
    /** Whether self-registration is enabled. Default: `true`. */
    allowRegistration?: boolean
    /** Path scope for the host-only refresh cookie. Default: `"/auth"`. */
    refreshCookiePath?: string
    /** Primary signing algorithm. Default: `"ES256"`. */
    primarySigningAlg?: SigningAlgorithm
    /** Mount `/.well-known/jwks.json`. Default: `true`. */
    exposeJwksEndpoint?: boolean
    /** Optional shared revocation cache. */
    revocationCache?: SessionRevocationCache
    /** Additional permission definitions to expose in OpenAPI (`Auth.Permissions`) and `/roles/permissions`. */
    permissions?: readonly PermissionDefinition[]
    /** Additional role definitions to expose in OpenAPI (`Auth.Roles`). */
    roles?: readonly RoleDefinition[]
    logger?: Logger
}

const CLIENT_TYPES = new Set<ClientType>(["web", "extension", "mobile", "desktop", "tv"])

function resolveClientMeta(
    request: Request,
    bodyMeta?: { clientType?: string; deviceName?: string } | null,
): ClientMeta {
    const headerType = request.headers.get("x-client-type")?.trim().toLowerCase()
    const rawType = (bodyMeta?.clientType ?? headerType ?? "web").toLowerCase()
    const clientType: ClientType = CLIENT_TYPES.has(rawType as ClientType)
        ? (rawType as ClientType)
        : "web"
    const deviceName =
        bodyMeta?.deviceName?.trim() ||
        request.headers.get("x-device-name")?.trim() ||
        null
    return {
        clientType,
        deviceName,
        userAgent: request.headers.get("user-agent"),
        ipAddress: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
    }
}

function getInteractiveSession(request: Request): AuthSession | null {
    const session = getRequestAuthSession(request)
    if (!session?.valid || !session.user) return null
    return session
}

export function createEleuthiaAuth(options: EleuthiaAuthOptions) {
    const aot = inAotBuild()
    const appId = (options.appId?.trim() || "eleuthia").toLowerCase()
    const tokenConfig = createTokenConfig({
        namespace: options.namespace ?? options.tokens?.namespace,
        ...options.tokens,
    })
    const isProd = options.isProd ?? process.env.NODE_ENV === "production"
    const accessTtlSeconds = options.accessTtlSeconds ?? 900
    const refreshTtlSeconds = options.refreshTtlSeconds ?? 2_592_000
    const rpName = options.rpName ?? "Eleuthia"
    const cookieConfig = {
        tokenConfig,
        baseDomain: options.baseDomain,
        isProd,
        refreshCookiePath: options.refreshCookiePath ?? "/auth",
    }

    const store = new EphemeralStore(aot ? null : options.redis, `${tokenConfig.namespace}:`)
    const revocationCache =
        options.revocationCache ??
        new SessionRevocationCache({
            store,
            discovery: aot ? null : options.discovery,
        })

    const keyManager = new SigningKeyManager({
        storage: options.adapter,
        encryptionKey: options.encryptionKey,
        primaryAlg: options.primarySigningAlg ?? "ES256",
        supportedAlgs: ["ES256", "EdDSA"],
    })

    const emailSender =
        options.emailSender ?? createSmtpEmailSender(options.smtp, options.logger, rpName)

    const rolesService = createRolesService(options.adapter)
    const mfaService = createMfaService({
        adapter: options.adapter,
        store,
        encryptionKey: options.encryptionKey,
        emailSender,
        issuerName: rpName,
    })
    const passkeysService = createPasskeysService({
        adapter: options.adapter,
        store,
        baseDomain: options.baseDomain,
        rpName,
        allowedOrigins: options.allowedWebAuthnOrigins,
    })
    const quickConnectService = createQuickConnectService({
        store,
        qrBaseUrl: options.quickConnectQrBaseUrl,
    })
    const apiKeysService = createApiKeysService({
        adapter: options.adapter,
        rolesService,
        tokenConfig,
        revocationCache,
        discovery: aot ? null : options.discovery,
    })
    const authService = createAuthService({
        adapter: options.adapter,
        store,
        keyManager,
        tokenConfig,
        revocationCache,
        mfaService,
        rolesService,
        issuer: options.issuer.replace(/\/$/, ""),
        accessTtlSeconds,
        refreshTtlSeconds,
        tvRefreshTtlSeconds: options.tvRefreshTtlSeconds,
        allowRegistration: options.allowRegistration,
        discovery: aot ? null : options.discovery,
    })

    const localProvider: LocalAuthProvider = {
        getJwks: () => keyManager.getJwks(),
        verifyApiKey: (fullKey, targetAppId) => apiKeysService.verifyKey(fullKey, targetAppId),
        verifyJwt: (rawJwt, opts) => keyManager.verifyToken(rawJwt, opts),
        getUserAccess: async (userId, targetAppId) => {
            const access = await rolesService.getUserAccess(userId, targetAppId)
            return { roles: access.roles, permissions: access.permissions }
        },
    }

    function deliverTokens(cookie: CookieBag, issued: IssuedTokensResult) {
        if (issued.clientType === "web") {
            setAuthCookies(cookie, cookieConfig, issued)
            // Omit refreshToken from web JSON response so XSS on any *.nl.com app cannot steal it
            return {
                accessToken: issued.accessToken,
                expiresAt: issued.expiresAt,
                sessionId: issued.sessionId,
                clientType: issued.clientType,
                user: issued.user,
            }
        }
        return {
            accessToken: issued.accessToken,
            refreshToken: issued.refreshToken,
            expiresAt: issued.expiresAt,
            sessionId: issued.sessionId,
            clientType: issued.clientType,
            user: issued.user,
        }
    }

    const permissionCatalog: PermissionDefinition[] = [
        ...BUILT_IN_PERMISSIONS,
        ...(options.permissions ?? []).filter(
            (p) => !BUILT_IN_PERMISSIONS.some((b) => b.id === p.id),
        ),
    ]
    const roleCatalog: RoleDefinition[] = [...(options.roles ?? [])]
    const rbacModels = buildRbacModelSchemas({
        permissions: permissionCatalog,
        roles: roleCatalog,
        prefix: "Auth",
    })
    const combinedModels = { ...authModels, ...rbacModels }

    const jwksRoute =
        options.exposeJwksEndpoint !== false
            ? new Elysia({ name: `${appId}-jwks-route`, seed: `${appId}:${tokenConfig.namespace}` })
                .use(authGuardPlugin)
                .model(combinedModels)
                .get(
                    "/.well-known/jwks.json",
                    {
                        public: true,
                        response: {
                            200: "Common.Jwks",
                        },
                        detail: { summary: "JSON Web Key Set", tags: ["OIDC"] },
                    },
                    () => keyManager.getJwks(),
                )
            : new Elysia({ name: `${appId}-jwks-disabled`, seed: `${appId}:${tokenConfig.namespace}` })

    // Core /auth routes
    const authRoutes = new Elysia({ name: `${appId}-auth-routes`, prefix: "/auth" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .post(
            "/check-availability",
            {
                public: true,
                body: "Auth.CheckAvailabilityPost.Body",
                response: {
                    200: "Auth.CheckAvailabilityPost.Response",
                },
                detail: { summary: "Check if username or email is available", tags: ["Auth"] },
            },
            ({ body }) => authService.checkAvailability(body),
        )
        .post(
            "/register",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.RegisterPost.Body",
                response: {
                    201: "Common.IssuedTokens",
                    400: "Common.Error",
                    403: "Common.Error",
                    409: "Common.Error",
                    422: "Common.Error",
                },
                detail: { summary: "Register a new user account", tags: ["Auth"] },
            },
            async ({ body, request, cookie, status }) => {
                const meta = resolveClientMeta(request, body)
                const result = await authService.register(body, meta)
                if (!result.ok) {
                    const code = result.code === "CONFLICT" ? 409 : result.code === "FORBIDDEN" ? 403 : 400
                    return status(code, { error: result.message })
                }
                return status(201, deliverTokens(cookie as CookieBag, result.data))
            },
        )
        .post(
            "/login",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.LoginPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    202: "Auth.LoginPost.MfaRequired",
                    401: "Common.Error",
                },
                detail: { summary: "Login with username/email and password", tags: ["Auth"] },
            },
            async ({ body, request, cookie, status }) => {
                const meta = resolveClientMeta(request, body)
                const result = await authService.login(body, meta)
                if (!result.ok) {
                    return status(401, { error: result.message })
                }
                if (result.status === "mfa_required") {
                    return status(202, {
                        status: "mfa_required" as const,
                        mfaTicket: result.mfaTicket,
                        methods: result.methods,
                        expiresInSeconds: result.expiresInSeconds,
                    })
                }
                return deliverTokens(cookie as CookieBag, result.data)
            },
        )
        .post(
            "/mfa/totp",
            {
                public: true,
                body: "Auth.MfaTotpPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Complete login with TOTP code", tags: ["Auth"] },
            },
            async ({ body, cookie, status }) => {
                const result = await authService.completeMfaTicket(body.mfaTicket, "totp", (user) =>
                    mfaService.verifyTotpForUser(user, body.code),
                )
                if (!result.ok) return status(401, { error: result.message })
                return deliverTokens(cookie as CookieBag, result.data)
            },
        )
        .post(
            "/mfa/backup",
            {
                public: true,
                body: "Auth.MfaBackupPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Complete login with single-use backup code", tags: ["Auth"] },
            },
            async ({ body, cookie, status }) => {
                const result = await authService.completeMfaTicket(body.mfaTicket, "backup", (user) =>
                    mfaService.consumeBackupCode(user, body.code),
                )
                if (!result.ok) return status(401, { error: result.message })
                return deliverTokens(cookie as CookieBag, result.data)
            },
        )
        .post(
            "/mfa/email/send",
            {
                public: true,
                body: "Auth.MfaEmailSendPost.Body",
                response: {
                    200: "Auth.MfaEmailSendPost.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    429: "Common.Error",
                },
                detail: { summary: "Send email 2FA code for pending login ticket", tags: ["Auth"] },
            },
            async ({ body, status }) => {
                const ticket = await authService.getMfaTicket(body.mfaTicket)
                if (!ticket || !ticket.methods.includes("email")) {
                    return status(400, { error: "Email 2FA not available for this ticket" })
                }
                const user = await options.adapter.findUserById(ticket.userId)
                if (!user) return status(401, { error: "Invalid MFA ticket" })
                const sent = await mfaService.sendEmailOtp(user, "login", ticket.ticketId)
                if (!sent.ok) return status(429, { error: sent.message })
                return { ok: true, expiresInSeconds: sent.expiresInSeconds }
            },
        )
        .post(
            "/mfa/email/verify",
            {
                public: true,
                body: "Auth.MfaEmailVerifyPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Complete login with email 2FA code", tags: ["Auth"] },
            },
            async ({ body, cookie, status }) => {
                const result = await authService.completeMfaTicket(
                    body.mfaTicket,
                    "email",
                    (user, state) => mfaService.verifyEmailOtp(user.id, "login", state.ticketId, body.code),
                )
                if (!result.ok) return status(401, { error: result.message })
                return deliverTokens(cookie as CookieBag, result.data)
            },
        )
        .post(
            "/mfa/passkey/options",
            {
                public: true,
                body: "Auth.MfaPasskeyOptionsPost.Body",
                response: {
                    200: "Auth.PasskeyOptionsPost.Response",
                    400: "Common.Error",
                },
                detail: { summary: "Get passkey assertion options for pending MFA ticket", tags: ["Auth"] },
            },
            async ({ body, status }) => {
                const ticket = await authService.getMfaTicket(body.mfaTicket)
                if (!ticket || !ticket.methods.includes("passkey")) {
                    return status(400, { error: "Passkey 2FA not available for this ticket" })
                }
                const res = await passkeysService.createAuthOptions({
                    purpose: "mfa",
                    userId: ticket.userId,
                    ticketId: ticket.ticketId,
                })
                return {
                    challengeId: res.challengeId,
                    options: res.options as unknown as Record<string, unknown>,
                }
            },
        )
        .post(
            "/mfa/passkey/verify",
            {
                public: true,
                body: "Auth.MfaPasskeyVerifyPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Complete login with passkey 2FA assertion", tags: ["Auth"] },
            },
            async ({ body, cookie, status }) => {
                const result = await authService.completeMfaTicket(
                    body.mfaTicket,
                    "passkey",
                    async (user, state) => {
                        const verified = await passkeysService.verifyAuthAssertion({
                            challengeId: body.challengeId,
                            purpose: "mfa",
                            expectedUserId: user.id,
                            expectedTicketId: state.ticketId,
                            response: body.response as unknown as AuthenticationResponseJSON,
                        })
                        return verified.ok
                    },
                )
                if (!result.ok) return status(401, { error: result.message })
                return deliverTokens(cookie as CookieBag, result.data)
            },
        )
        .post(
            "/passkey/options",
            {
                public: true,
                body: "Auth.PasskeyOptionsPost.Body",
                response: {
                    200: "Auth.PasskeyOptionsPost.Response",
                },
                detail: { summary: "Start passwordless passkey login", tags: ["Auth"] },
            },
            async ({ body }) => {
                const res = await passkeysService.createAuthOptions({
                    purpose: "login",
                    identifier: body?.identifier,
                })
                return {
                    challengeId: res.challengeId,
                    options: res.options as unknown as Record<string, unknown>,
                }
            },
        )
        .post(
            "/passkey/verify",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.PasskeyVerifyPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Complete passwordless passkey login", tags: ["Auth"] },
            },
            async ({ body, request, cookie, status }) => {
                const verified = await passkeysService.verifyAuthAssertion({
                    challengeId: body.challengeId,
                    purpose: "login",
                    response: body.response as unknown as AuthenticationResponseJSON,
                })
                if (!verified.ok) return status(401, { error: verified.message })
                const meta = resolveClientMeta(request, body)
                const issued = await authService.issueSession(verified.user, meta, ["passkey"])
                return deliverTokens(cookie as CookieBag, issued)
            },
        )
        .post(
            "/quick-connect/init",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.QuickConnectInitPost.Body",
                response: {
                    200: "Auth.QuickConnectInitPost.Response",
                },
                detail: { summary: "Initialize Quick Connect device pairing", tags: ["Auth"] },
            },
            ({ body, request }) => {
                const meta = resolveClientMeta(request, body ?? undefined)
                return quickConnectService.init({
                    clientType: meta.clientType,
                    deviceName: meta.deviceName ?? undefined,
                    ipAddress: meta.ipAddress,
                    userAgent: meta.userAgent,
                })
            },
        )
        .post(
            "/quick-connect/poll",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.QuickConnectPollPost.Body",
                response: {
                    200: "Auth.QuickConnectPollPost.Response",
                    401: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Poll Quick Connect pairing approval status", tags: ["Auth"] },
            },
            async ({ body, request, cookie, status }) => {
                const state = await quickConnectService.consumeIfApproved(body.secret)
                if (state.status === "not_found") {
                    return status(404, { error: "Pairing request not found or expired" })
                }
                if (state.status === "pending") {
                    return { status: "pending" as const }
                }
                const user = await options.adapter.findUserById(state.userId)
                if (!user || user.disabled) {
                    return status(401, { error: "Account not found or disabled" })
                }
                const issued = await authService.issueSession(
                    user,
                    {
                        clientType: state.clientType,
                        deviceName: state.deviceName,
                        userAgent: request.headers.get("user-agent"),
                        ipAddress: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
                    },
                    ["quick_connect"],
                )
                return {
                    status: "approved" as const,
                    ...deliverTokens(cookie as CookieBag, issued),
                }
            },
        )
        .get(
            "/quick-connect/inspect",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                query: "Auth.QuickConnectInspectGet.Query",
                response: {
                    200: "Auth.QuickConnectInspectGet.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Inspect a Quick Connect device before approving", tags: ["Auth"] },
            },
            async ({ query, status }) => {
                const info = await quickConnectService.inspect(query.code)
                if (!info) return status(404, { error: "Code not found or expired" })
                return info
            },
        )
        .post(
            "/quick-connect/approve",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Auth.QuickConnectApprovePost.Body",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Approve a Quick Connect device pairing", tags: ["Auth"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const ok = await quickConnectService.approve(session.user!.id, body.code)
                if (!ok) return status(404, { error: "Code not found or expired" })
                return { ok: true }
            },
        )
        .post(
            "/refresh",
            {
                public: true,
                headers: "Common.ClientMetaHeaders",
                body: "Auth.RefreshPost.Body",
                response: {
                    200: "Common.IssuedTokens",
                    401: "Common.Error",
                },
                detail: { summary: "Rotate refresh token and issue new access JWT", tags: ["Auth"] },
            },
            async ({ body, request, cookie, status }) => {
                const bag = cookie as CookieBag
                const rawCookie = bag[tokenConfig.refreshCookieName]?.value
                const refreshToken =
                    body?.refreshToken ?? (typeof rawCookie === "string" ? rawCookie : undefined)
                if (!refreshToken) {
                    clearAuthCookies(bag, cookieConfig)
                    return status(401, { error: "Missing refresh token" })
                }
                const result = await authService.refreshSession(refreshToken, {
                    userAgent: request.headers.get("user-agent"),
                    ipAddress: request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || null,
                })
                if (!result.ok) {
                    clearAuthCookies(bag, cookieConfig)
                    return status(401, { error: result.message })
                }
                return deliverTokens(bag, result.data)
            },
        )
        .post(
            "/logout",
            {
                public: true,
                headers: "Common.AuthHeaders",
                body: "Auth.LogoutPost.Body",
                response: {
                    200: "Common.Ok",
                },
                detail: { summary: "Logout and revoke current session", tags: ["Auth"] },
            },
            async ({ body, request, cookie }) => {
                const bag = cookie as CookieBag
                const session = getRequestAuthSession(request)
                const rawCookie = bag[tokenConfig.refreshCookieName]?.value
                const rt = body?.refreshToken ?? (typeof rawCookie === "string" ? rawCookie : undefined)
                await authService.logoutSession(session?.sessionId ?? null, rt)
                clearAuthCookies(bag, cookieConfig)
                return { ok: true }
            },
        )
        .get(
            "/me",
            {
                auth: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Auth.MeGet.Response",
                    401: "Common.Error",
                },
                detail: { summary: "Get currently authenticated user and session info", tags: ["Auth"] },
            },
            async ({ request }) => {
                const session = getInteractiveSession(request)!
                const fullUser = await options.adapter.findUserById(session.user!.id)
                const access = await rolesService.getUserAccess(session.user!.id, null)
                return {
                    user: fullUser ? toSessionUser(fullUser) : session.user!,
                    authKind: session.kind,
                    sessionId: session.sessionId,
                    amr: session.amr,
                    scopes: session.scopes,
                    roles: access.roles,
                    permissions: access.permissions,
                }
            },
        )
        .post(
            "/password/change",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Auth.PasswordChangePost.Body",
                response: {
                    200: "Common.Ok",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                    422: "Common.Error",
                },
                detail: { summary: "Change account password and revoke other sessions", tags: ["Auth"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await authService.changePassword(
                    session.user!.id,
                    body.currentPassword,
                    body.newPassword,
                    session.sessionId,
                )
                if (!res.ok) {
                    return status(res.code === "UNAUTHORIZED" ? 401 : 400, { error: res.message })
                }
                return { ok: true }
            },
        )

    // Session management routes
    const sessionRoutes = new Elysia({ name: `${appId}-session-routes`, prefix: "/sessions" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .get(
            "/",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Sessions.Get.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "List active sessions for current user", tags: ["Sessions"] },
            },
            async ({ request }) => {
                const session = getInteractiveSession(request)!
                const sessions = await authService.listSessions(session.user!.id)
                return {
                    currentSessionId: session.sessionId,
                    sessions,
                }
            },
        )
        .delete(
            "/:id",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                params: "Sessions.ByIdDelete.Params",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Revoke a specific device session", tags: ["Sessions"] },
            },
            async ({ params, request, status }) => {
                const session = getInteractiveSession(request)!
                const ok = await authService.revokeSessionById(session.user!.id, params.id)
                if (!ok) return status(404, { error: "Session not found" })
                return { ok: true }
            },
        )
        .delete(
            "/",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Sessions.Delete.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Revoke all other sessions", tags: ["Sessions"] },
            },
            async ({ request }) => {
                const session = getInteractiveSession(request)!
                const revoked = await authService.revokeAllOtherSessions(
                    session.user!.id,
                    session.sessionId,
                )
                return { ok: true, revoked }
            },
        )

    // MFA management routes
    const mfaRoutes = new Elysia({ name: `${appId}-mfa-routes`, prefix: "/mfa" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .get(
            "/status",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Mfa.StatusGet.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Get MFA enrollment status", tags: ["MFA"] },
            },
            async ({ request, status }) => {
                const session = getInteractiveSession(request)!
                const mfaStatus = await mfaService.getStatus(session.user!.id)
                if (!mfaStatus) return status(404, { error: "User not found" })
                return mfaStatus
            },
        )
        .post(
            "/totp/setup",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Mfa.TotpSetupPost.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Begin TOTP authenticator setup", tags: ["MFA"] },
            },
            async ({ request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.beginTotpSetup(session.user!.id)
                if (!res) return status(404, { error: "User not found" })
                return res
            },
        )
        .post(
            "/totp/enable",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Mfa.TotpEnablePost.Body",
                response: {
                    200: "Common.Ok",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                    422: "Common.Error",
                },
                detail: { summary: "Verify and enable TOTP 2FA", tags: ["MFA"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.enableTotp(session.user!.id, body.code)
                if (!res.ok) return status(400, { error: res.message })
                return { ok: true }
            },
        )
        .post(
            "/totp/disable",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Mfa.TotpDisablePost.Body",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Disable TOTP 2FA", tags: ["MFA"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.disableTotp(session.user!.id, body.password)
                if (!res.ok) return status(401, { error: res.message })
                return { ok: true }
            },
        )
        .post(
            "/email/send-setup",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Mfa.EmailSendSetupPost.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                    429: "Common.Error",
                },
                detail: { summary: "Send email OTP to enable Email 2FA", tags: ["MFA"] },
            },
            async ({ request, status }) => {
                const session = getInteractiveSession(request)!
                const user = await options.adapter.findUserById(session.user!.id)
                if (!user) return status(404, { error: "User not found" })
                const res = await mfaService.sendEmailOtp(user, "setup", user.id)
                if (!res.ok) return status(429, { error: res.message })
                return { ok: true, expiresInSeconds: res.expiresInSeconds }
            },
        )
        .post(
            "/email/enable",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Mfa.EmailEnablePost.Body",
                response: {
                    200: "Common.Ok",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                    422: "Common.Error",
                },
                detail: { summary: "Verify email OTP and enable Email 2FA", tags: ["MFA"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.enableEmailMfa(session.user!.id, body.code)
                if (!res.ok) return status(400, { error: res.message })
                return { ok: true }
            },
        )
        .post(
            "/email/disable",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Mfa.EmailDisablePost.Body",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Disable Email 2FA", tags: ["MFA"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.disableEmailMfa(session.user!.id, body.password)
                if (!res.ok) return status(401, { error: res.message })
                return { ok: true }
            },
        )
        .post(
            "/backup-codes/regenerate",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Mfa.BackupCodesRegeneratePost.Body",
                response: {
                    200: "Mfa.BackupCodesRegeneratePost.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Regenerate 10 single-use backup codes", tags: ["MFA"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await mfaService.regenerateBackupCodes(session.user!.id, body.password)
                if (!res.ok) return status(401, { error: res.message })
                return { codes: res.codes }
            },
        )

    // Passkey management routes
    const passkeyRoutes = new Elysia({ name: `${appId}-passkey-routes`, prefix: "/passkeys" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .get(
            "/",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Passkeys.Get.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "List registered passkeys", tags: ["Passkeys"] },
            },
            async ({ request }) => {
                const session = getInteractiveSession(request)!
                return { passkeys: await passkeysService.listPasskeys(session.user!.id) }
            },
        )
        .post(
            "/register/options",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "Passkeys.RegisterOptionsPost.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Start WebAuthn passkey registration", tags: ["Passkeys"] },
            },
            async ({ request, status }) => {
                const session = getInteractiveSession(request)!
                const user = await options.adapter.findUserById(session.user!.id)
                if (!user) return status(404, { error: "User not found" })
                const res = await passkeysService.createRegisterOptions(user)
                return {
                    challengeId: res.challengeId,
                    options: res.options as unknown as Record<string, unknown>,
                }
            },
        )
        .post(
            "/register/verify",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "Passkeys.RegisterVerifyPost.Body",
                response: {
                    201: "Passkeys.RegisterVerifyPost.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Verify and save new WebAuthn passkey", tags: ["Passkeys"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await passkeysService.verifyRegister(session.user!.id, {
                    challengeId: body.challengeId,
                    name: body.name,
                    response: body.response as unknown as RegistrationResponseJSON,
                })
                if (!res.ok) return status(400, { error: res.message })
                return status(201, { passkey: res.passkey })
            },
        )
        .patch(
            "/:id",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                params: "Passkeys.ById.Params",
                body: "Passkeys.ByIdPatch.Body",
                response: {
                    200: "Passkeys.ByIdPatch.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Rename a passkey", tags: ["Passkeys"] },
            },
            async ({ params, body, request, status }) => {
                const session = getInteractiveSession(request)!
                const updated = await passkeysService.renamePasskey(
                    session.user!.id,
                    params.id,
                    body.name,
                )
                if (!updated) return status(404, { error: "Passkey not found" })
                return { passkey: updated }
            },
        )
        .delete(
            "/:id",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                params: "Passkeys.ById.Params",
                body: "Passkeys.ByIdDelete.Body",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Delete a passkey", tags: ["Passkeys"] },
            },
            async ({ params, body, request, status }) => {
                const session = getInteractiveSession(request)!
                const res = await passkeysService.deletePasskey(
                    session.user!.id,
                    params.id,
                    body.password,
                )
                if (res === "bad_password") return status(401, { error: "Invalid password" })
                if (res === "not_found") return status(404, { error: "Passkey not found" })
                return { ok: true }
            },
        )

    // API Key management routes
    const apiKeyRoutes = new Elysia({ name: `${appId}-apikey-routes`, prefix: "/api-keys" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .get(
            "/",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                response: {
                    200: "ApiKeys.Get.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "List user API keys", tags: ["API Keys"] },
            },
            async ({ request }) => {
                const session = getInteractiveSession(request)!
                return { apiKeys: await apiKeysService.listKeys(session.user!.id) }
            },
        )
        .post(
            "/",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                body: "ApiKeys.Post.Body",
                response: {
                    201: "ApiKeys.Post.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Create a scoped API key", tags: ["API Keys"] },
            },
            async ({ body, request, status }) => {
                const session = getInteractiveSession(request)!
                const created = await apiKeysService.createKey(session.user!.id, body)
                return status(201, created)
            },
        )
        .patch(
            "/:id",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                params: "ApiKeys.ById.Params",
                body: "ApiKeys.ByIdPatch.Body",
                response: {
                    200: "ApiKeys.ByIdPatch.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Update an API key", tags: ["API Keys"] },
            },
            async ({ params, body, request, status }) => {
                const session = getInteractiveSession(request)!
                const updated = await apiKeysService.updateKey(session.user!.id, params.id, body)
                if (!updated) return status(404, { error: "API key not found" })
                return { apiKey: updated }
            },
        )
        .delete(
            "/:id",
            {
                interactive: true,
                headers: "Common.AuthHeaders",
                params: "ApiKeys.ById.Params",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Delete and revoke an API key", tags: ["API Keys"] },
            },
            async ({ params, request, status }) => {
                const session = getInteractiveSession(request)!
                const ok = await apiKeysService.deleteKey(session.user!.id, params.id)
                if (!ok) return status(404, { error: "API key not found" })
                return { ok: true }
            },
        )

    // Roles & RBAC routes
    const roleRoutes = new Elysia({ name: `${appId}-role-routes`, prefix: "/roles" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .get(
            "/permissions",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                response: {
                    200: "Roles.PermissionsGet.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "List built-in and registered permissions", tags: ["Roles"] },
            },
            async () => {
                const map = new Map<string, { id: string; description: string; builtIn: boolean }>()
                for (const p of permissionCatalog) {
                    map.set(p.id, { ...p, builtIn: true })
                }
                const allRoles = await rolesService.listRoles()
                for (const role of allRoles) {
                    for (const perm of role.permissions) {
                        if (!map.has(perm)) {
                            map.set(perm, { id: perm, description: "", builtIn: false })
                        }
                    }
                }
                return { permissions: [...map.values()].sort((a, b) => a.id.localeCompare(b.id)) }
            },
        )
        .get(
            "/me",
            {
                auth: true,
                headers: "Common.AuthHeaders",
                query: "Roles.MeGet.Query",
                response: {
                    200: "Roles.MeGet.Response",
                    401: "Common.Error",
                },
                detail: { summary: "Get effective roles and permissions for current user", tags: ["Roles"] },
            },
            async ({ query, request }) => {
                const session = getInteractiveSession(request)!
                return rolesService.getUserAccess(session.user!.id, query.appId)
            },
        )
        .get(
            "/",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                query: "Roles.Get.Query",
                response: {
                    200: "Roles.Get.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "List roles", tags: ["Roles"] },
            },
            async ({ query }) => {
                await seedConfiguredRoles()
                const roles = await rolesService.listRoles({
                    appId: query.appId,
                    includeGlobal: query.includeGlobal !== "false",
                })
                return { roles }
            },
        )
        .post(
            "/",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                body: "Roles.Post.Body",
                response: {
                    201: "Roles.Post.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                    409: "Common.Error",
                },
                detail: { summary: "Create a role", tags: ["Roles"] },
            },
            async ({ body, status }) => {
                const res = await rolesService.createRole(body)
                if (!res.ok) return status(res.code === "CONFLICT" ? 409 : 400, { error: res.message })
                return status(201, { role: res.role })
            },
        )
        .patch(
            "/:id",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                params: "Roles.ById.Params",
                body: "Roles.ByIdPatch.Body",
                response: {
                    200: "Roles.ByIdPatch.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                    409: "Common.Error",
                },
                detail: { summary: "Update a role", tags: ["Roles"] },
            },
            async ({ params, body, status }) => {
                const res = await rolesService.updateRole(params.id, body)
                if (!res.ok) {
                    const code = res.code === "NOT_FOUND" ? 404 : res.code === "CONFLICT" ? 409 : 400
                    return status(code, { error: res.message })
                }
                return { role: res.role }
            },
        )
        .delete(
            "/:id",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                params: "Roles.ById.Params",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Delete a role", tags: ["Roles"] },
            },
            async ({ params, status }) => {
                const ok = await rolesService.deleteRole(params.id)
                if (!ok) return status(404, { error: "Role not found" })
                return { ok: true }
            },
        )
        .put(
            "/apps/:appId",
            {
                public: true,
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                params: "Roles.AppsByAppId.Params",
                body: "Roles.AppsByAppIdPut.Body",
                response: {
                    200: "Roles.AppsByAppIdPut.Response",
                    400: "Common.Error",
                    401: "Common.Error",
                    403: "Common.Error",
                },
                detail: { summary: "Sync app-scoped role definitions", tags: ["Roles"] },
            },
            async ({ params, body, status }) => {
                const res = await rolesService.syncAppRoles(params.appId, body.roles)
                if (!res.ok) return status(400, { error: res.message })
                return { appId: res.appId, roles: res.roles }
            },
        )
        .post(
            "/users/:userId",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                params: "Roles.UsersByUserId.Params",
                body: "Roles.UsersByUserIdPost.Body",
                response: {
                    200: "Roles.UsersByUserIdPost.Response",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Assign a role to a user", tags: ["Roles"] },
            },
            async ({ params, body, status }) => {
                const res = await rolesService.assignRoleToUser(params.userId, body.roleId)
                if (!res.ok) return status(404, { error: res.message })
                return res
            },
        )
        .delete(
            "/users/:userId/:roleId",
            {
                permissions: [PERMISSION_MANAGE_ROLES],
                headers: "Common.AuthHeaders",
                params: "Roles.UsersByUserIdByRoleId.Params",
                response: {
                    200: "Common.Ok",
                    401: "Common.Error",
                    403: "Common.Error",
                    404: "Common.Error",
                },
                detail: { summary: "Remove a role from a user", tags: ["Roles"] },
            },
            async ({ params, status }) => {
                const ok = await rolesService.removeRoleFromUser(params.userId, params.roleId)
                if (!ok) return status(404, { error: "Role assignment not found" })
                return { ok: true }
            },
        )

    // Internal peer-only routes (called via HMAC-signed discovery.appClient)
    const internalRoutes = new Elysia({ name: `${appId}-internal-auth`, prefix: "/internal/auth" })
        .use(authGuardPlugin)
        .model(combinedModels)
        .post(
            "/verify-key",
            {
                public: true,
                internalOnly: true,
                body: "InternalAuth.VerifyKeyPost.Body",
                response: {
                    200: "InternalAuth.VerifyKeyPost.Response",
                    403: "Common.Error",
                },
                detail: { hide: true },
            },
            async ({ body, request }) => {
                const ip = request.headers.get("x-nl-client-ip")
                return apiKeysService.verifyKey(body.apiKey, body.appId, ip)
            },
        )
        .get(
            "/user-access/:userId",
            {
                public: true,
                internalOnly: true,
                params: "InternalAuth.UserAccessByUserId.Params",
                query: "InternalAuth.UserAccessByUserId.Query",
                response: {
                    200: "InternalAuth.UserAccessByUserIdGet.Response",
                    403: "Common.Error",
                },
                detail: { hide: true },
            },
            async ({ params, query }) => rolesService.getUserAccess(params.userId, query.appId),
        )

    let rolesSeeded = false
    let rolesSeedPromise: Promise<void> | null = null

    async function seedConfiguredRoles(): Promise<void> {
        if (aot || rolesSeeded || roleCatalog.length === 0) return
        if (rolesSeedPromise) return rolesSeedPromise
        rolesSeedPromise = (async () => {
            try {
                for (const role of roleCatalog) {
                    const scopeAppId = role.appId ?? null
                    const existing = await options.adapter.findRoleByScopeAndName(scopeAppId, role.id)
                    if (!existing) {
                        await rolesService.createRole({
                            appId: scopeAppId,
                            name: role.id,
                            description: role.description,
                            permissions: role.permissions,
                        })
                    }
                }
                rolesSeeded = true
            } catch (err) {
                options.logger?.warn("Failed to seed configured roles: {error}", {
                    error: err instanceof Error ? err.message : String(err),
                })
            } finally {
                rolesSeedPromise = null
            }
        })()
        return rolesSeedPromise
    }

    const plugin = new Elysia({
        name: `eleuthia-auth-provider-${appId}`,
        seed: `${appId}:${tokenConfig.namespace}`,
    })
        .onStart(async () => {
            await seedConfiguredRoles()
        })
        .use(authGuardPlugin)
        .model(combinedModels)
        .use(jwksRoute)
        .use(authRoutes)
        .use(sessionRoutes)
        .use(mfaRoutes)
        .use(passkeyRoutes)
        .use(apiKeyRoutes)
        .use(roleRoutes)
        .use(internalRoutes)

    return {
        plugin,
        keyManager,
        localProvider,
        tokenConfig,
        revocationCache,
        store,
        seedConfiguredRoles,
        services: {
            auth: authService,
            mfa: mfaService,
            passkeys: passkeysService,
            quickConnect: quickConnectService,
            apiKeys: apiKeysService,
            roles: rolesService,
        },
    }
}

export type EleuthiaAuthProvider = ReturnType<typeof createEleuthiaAuth>
