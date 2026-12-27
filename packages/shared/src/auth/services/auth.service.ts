import {
    AUTH_EVENT_REVOKED,
    formatAccessToken,
    generateHexId,
    generateRandomToken,
    generateRefreshToken,
    sha256Hex,
    type AccessTokenClaims,
    type ClientType,
    type DiscoveryLike,
    type EphemeralStore,
    type MfaMethod,
    type RevokedEventPayload,
    type SessionUser,
    type SigningKeyManager,
    type TokenPrefixConfig,
} from "../../auth-core/index.ts"
import type { SessionRevocationCache } from "../../session/index.ts"
import { toSessionUser, type AuthStorageAdapter, type StoredSessionRecord, type StoredUserRecord } from "../adapter.ts"
import {
    generateUserPqeKeys,
    hashPassword,
    rewrapUserPqePrivateKey,
    validatePasswordStrength,
    verifyPassword,
} from "../crypto.ts"
import type { MfaService } from "./mfa.service.ts"
import type { RolesService } from "./roles.service.ts"

const MFA_TICKET_TTL_SECONDS = 300
const MFA_MAX_ATTEMPTS = 5
const REFRESH_GRACE_TTL_SECONDS = 10

export interface ClientMeta {
    clientType: ClientType
    deviceName: string | null
    userAgent: string | null
    ipAddress: string | null
}

export interface IssuedTokensResult {
    accessToken: string
    refreshToken: string
    accessTtlSeconds: number
    refreshTtlSeconds: number
    expiresAt: string
    sessionId: string
    clientType: ClientType
    user: SessionUser
}

export interface MfaTicketState {
    ticketId: string
    userId: string
    methods: MfaMethod[]
    attempts: number
    clientMeta: ClientMeta
}

interface GraceRotationResult {
    accessToken: string
    refreshToken: string
    accessTtlSeconds: number
    refreshTtlSeconds: number
    expiresAt: string
    sessionId: string
    clientType: ClientType
    userId: string
}

export interface SessionDto {
    id: string
    clientType: string
    deviceName: string | null
    userAgent: string | null
    ipAddress: string | null
    authMethods: string[]
    lastActiveAt: string
    expiresAt: string
    createdAt: string
}

function serializeSession(s: StoredSessionRecord): SessionDto {
    return {
        id: s.id,
        clientType: s.clientType,
        deviceName: s.deviceName,
        userAgent: s.userAgent,
        ipAddress: s.ipAddress,
        authMethods: [...s.authMethods],
        lastActiveAt: s.lastActiveAt.toISOString(),
        expiresAt: s.expiresAt.toISOString(),
        createdAt: s.createdAt.toISOString(),
    }
}

export function createAuthService(options: {
    adapter: AuthStorageAdapter
    store: EphemeralStore
    keyManager: SigningKeyManager
    tokenConfig: TokenPrefixConfig
    revocationCache: SessionRevocationCache
    mfaService: MfaService
    rolesService: RolesService
    issuer: string
    accessTtlSeconds: number
    refreshTtlSeconds: number
    tvRefreshTtlSeconds?: number
    allowRegistration?: boolean
    discovery?: DiscoveryLike | null
}) {
    const {
        adapter,
        store,
        keyManager,
        tokenConfig,
        revocationCache,
        mfaService,
        rolesService,
        issuer,
        accessTtlSeconds,
        refreshTtlSeconds,
        discovery,
    } = options
    const tvRefreshTtlSeconds = options.tvRefreshTtlSeconds ?? 180 * 24 * 3600
    const allowRegistration = options.allowRegistration ?? true

    async function emitRevoked(payload: RevokedEventPayload): Promise<void> {
        const ttl = payload.ttlSeconds ?? accessTtlSeconds + 60
        if (payload.type === "session" && payload.sid) {
            await revocationCache.markSessionRevoked(payload.sid, ttl)
        } else if (
            (payload.type === "user" || payload.type === "all_user_sessions") &&
            payload.userId &&
            typeof payload.securityVersion === "number"
        ) {
            await revocationCache.markUserSecurityVersion(payload.userId, payload.securityVersion, ttl)
        }
        if (discovery) {
            await discovery.appClient
                .emit<RevokedEventPayload>(AUTH_EVENT_REVOKED, { ...payload, ttlSeconds: ttl })
                .catch(() => {})
        }
    }

    async function mintAccessToken(params: {
        user: StoredUserRecord
        sessionId: string
        authMethods: string[]
        authTimeSeconds: number
        scopes?: string[]
        clientId?: string
        ttlSeconds?: number
    }): Promise<{ accessToken: string; expiresAt: string; ttlSeconds: number }> {
        const nowSeconds = Math.floor(Date.now() / 1000)
        const ttlSeconds = params.ttlSeconds ?? accessTtlSeconds
        const access = await rolesService.getUserAccess(params.user.id, null)
        const claims: AccessTokenClaims = {
            iss: issuer,
            sub: params.user.id,
            sid: params.sessionId,
            ...(params.clientId ? { cid: params.clientId } : {}),
            ver: params.user.securityVersion,
            amr: params.authMethods,
            auth_time: params.authTimeSeconds,
            scope: (params.scopes ?? ["openid", "profile", "email"]).join(" "),
            roles: access.roles,
            permissions: access.permissions,
            preferred_username: params.user.username,
            email: params.user.email,
            email_verified: params.user.emailVerified,
            ...(params.user.displayName ? { name: params.user.displayName } : {}),
            ...(params.user.avatarUrl ? { picture: params.user.avatarUrl } : {}),
            jti: generateHexId(12),
            iat: nowSeconds,
            exp: nowSeconds + ttlSeconds,
            typ: "at+jwt",
        }

        const rawJwt = await keyManager.signToken(claims, { typ: "JWT" })
        return {
            accessToken: formatAccessToken(rawJwt, tokenConfig),
            expiresAt: new Date((nowSeconds + ttlSeconds) * 1000).toISOString(),
            ttlSeconds,
        }
    }

    function getRefreshTtlForClient(clientType: ClientType): number {
        return clientType === "tv" ? tvRefreshTtlSeconds : refreshTtlSeconds
    }

    async function issueSession(
        user: StoredUserRecord,
        meta: ClientMeta,
        authMethods: string[],
        familyId?: string,
    ): Promise<IssuedTokensResult> {
        const now = new Date()
        const authTimeSeconds = Math.floor(now.getTime() / 1000)
        const rtTtl = getRefreshTtlForClient(meta.clientType)
        const refreshToken = generateRefreshToken(tokenConfig)
        const sessionId = generateHexId()
        const sessionFamilyId = familyId ?? generateHexId()

        await adapter.createSession({
            id: sessionId,
            userId: user.id,
            familyId: sessionFamilyId,
            refreshTokenHash: sha256Hex(refreshToken),
            clientType: meta.clientType,
            deviceName: meta.deviceName,
            userAgent: meta.userAgent,
            ipAddress: meta.ipAddress,
            authMethods,
            lastAuthenticatedAt: now,
            lastActiveAt: now,
            expiresAt: new Date(now.getTime() + rtTtl * 1000),
            revokedAt: null,
        })

        const minted = await mintAccessToken({
            user,
            sessionId,
            authMethods,
            authTimeSeconds,
        })

        return {
            accessToken: minted.accessToken,
            refreshToken,
            accessTtlSeconds: minted.ttlSeconds,
            refreshTtlSeconds: rtTtl,
            expiresAt: minted.expiresAt,
            sessionId,
            clientType: meta.clientType,
            user: toSessionUser(user),
        }
    }

    async function checkAvailability(input: { username?: string; email?: string }) {
        const username = input.username?.trim()
        const email = input.email?.trim().toLowerCase()
        const [byUser, byEmail] = await Promise.all([
            username ? adapter.findUserByUsername(username) : Promise.resolve(null),
            email ? adapter.findUserByEmail(email) : Promise.resolve(null),
        ])
        return {
            usernameTaken: Boolean(byUser),
            emailTaken: Boolean(byEmail),
        }
    }

    async function register(
        input: { username: string; email: string; password: string; displayName?: string },
        meta: ClientMeta,
    ): Promise<
        | { ok: true; data: IssuedTokensResult }
        | { ok: false; code: "BAD_REQUEST" | "FORBIDDEN" | "CONFLICT"; message: string }
    > {
        if (!allowRegistration) {
            return { ok: false, code: "FORBIDDEN", message: "Registration is disabled" }
        }
        const pwErr = validatePasswordStrength(input.password)
        if (pwErr) return { ok: false, code: "BAD_REQUEST", message: pwErr }

        const username = input.username.trim()
        const email = input.email.trim().toLowerCase()
        if (await adapter.findUserByUsername(username)) {
            return { ok: false, code: "CONFLICT", message: "Username already taken" }
        }
        if (await adapter.findUserByEmail(email)) {
            return { ok: false, code: "CONFLICT", message: "Email already in use" }
        }

        const passwordHash = await hashPassword(input.password)
        const pqe = generateUserPqeKeys(input.password)
        const created = await adapter.createUser({
            id: generateHexId(),
            username,
            email,
            emailVerified: false,
            displayName: input.displayName?.trim() || null,
            avatarUrl: null,
            passwordHash,
            passwordChangedAt: new Date(),
            securityVersion: 1,
            disabled: false,
            publicKey: pqe.publicKey,
            privateKey: pqe.privateKey,
            keyVersion: pqe.keyVersion,
            totpSecretEnc: null,
            totpEnabled: false,
            emailMfaEnabled: false,
            backupCodeHashes: [],
        })

        return { ok: true, data: await issueSession(created, meta, ["pwd"]) }
    }

    async function login(
        input: { identifier: string; password: string },
        meta: ClientMeta,
    ): Promise<
        | { ok: true; status: "authenticated"; data: IssuedTokensResult }
        | { ok: true; status: "mfa_required"; mfaTicket: string; methods: MfaMethod[]; expiresInSeconds: number }
        | { ok: false; code: "UNAUTHORIZED"; message: string }
    > {
        const id = input.identifier.trim()
        const user = (await adapter.findUserByUsername(id)) ?? (await adapter.findUserByEmail(id.toLowerCase()))
        if (!user || user.disabled) {
            return { ok: false, code: "UNAUTHORIZED", message: "Invalid credentials" }
        }
        if (!(await verifyPassword(input.password, user.passwordHash))) {
            return { ok: false, code: "UNAUTHORIZED", message: "Invalid credentials" }
        }

        const methods = await mfaService.getAvailableMethods(user)
        if (methods.length === 0) {
            return {
                ok: true,
                status: "authenticated",
                data: await issueSession(user, meta, ["pwd"]),
            }
        }

        const ticketId = generateRandomToken(24)
        const state: MfaTicketState = {
            ticketId,
            userId: user.id,
            methods,
            attempts: 0,
            clientMeta: meta,
        }
        await store.setJson(`mfa:ticket:${ticketId}`, state, MFA_TICKET_TTL_SECONDS)

        return {
            ok: true,
            status: "mfa_required",
            mfaTicket: ticketId,
            methods,
            expiresInSeconds: MFA_TICKET_TTL_SECONDS,
        }
    }

    async function getMfaTicket(ticketId: string): Promise<MfaTicketState | null> {
        return store.getJson<MfaTicketState>(`mfa:ticket:${ticketId}`)
    }

    async function bumpMfaTicketAttempt(state: MfaTicketState): Promise<void> {
        const nextAttempts = state.attempts + 1
        if (nextAttempts >= MFA_MAX_ATTEMPTS) {
            await store.del(`mfa:ticket:${state.ticketId}`)
            return
        }
        await store.setJson(
            `mfa:ticket:${state.ticketId}`,
            { ...state, attempts: nextAttempts },
            MFA_TICKET_TTL_SECONDS,
        )
    }

    async function completeMfaTicket(
        ticketId: string,
        method: MfaMethod,
        verifier: (user: StoredUserRecord, state: MfaTicketState) => Promise<boolean>,
    ): Promise<{ ok: true; data: IssuedTokensResult } | { ok: false; message: string }> {
        const state = await store.getJson<MfaTicketState>(`mfa:ticket:${ticketId}`)
        if (!state || !state.methods.includes(method)) {
            return { ok: false, message: "Invalid or expired MFA ticket" }
        }
        const user = await adapter.findUserById(state.userId)
        if (!user || user.disabled) {
            await store.del(`mfa:ticket:${ticketId}`)
            return { ok: false, message: "Invalid MFA ticket" }
        }

        const passed = await verifier(user, state)
        if (!passed) {
            await bumpMfaTicketAttempt(state)
            return { ok: false, message: "Invalid verification code" }
        }

        // Atomic consume so one mfaTicket can never mint two sessions
        const consumed = await store.getDelJson<MfaTicketState>(`mfa:ticket:${ticketId}`)
        if (!consumed) {
            return { ok: false, message: "MFA ticket already consumed" }
        }

        const data = await issueSession(user, consumed.clientMeta, ["pwd", method])
        return { ok: true, data }
    }

    async function refreshSession(
        refreshToken: string,
        meta: Partial<ClientMeta>,
    ): Promise<{ ok: true; data: IssuedTokensResult } | { ok: false; message: string }> {
        if (!refreshToken.startsWith(tokenConfig.refreshPrefix)) {
            return { ok: false, message: "Invalid refresh token format" }
        }
        const oldHash = sha256Hex(refreshToken)

        // Short concurrency grace window so parallel browser tabs refreshing simultaneously don't trigger reuse revocation
        const graced = await store.getJson<GraceRotationResult>(`rt:grace:${oldHash}`)
        if (graced) {
            const user = await adapter.findUserById(graced.userId)
            if (user && !user.disabled) {
                return {
                    ok: true,
                    data: {
                        accessToken: graced.accessToken,
                        refreshToken: graced.refreshToken,
                        accessTtlSeconds: graced.accessTtlSeconds,
                        refreshTtlSeconds: graced.refreshTtlSeconds,
                        expiresAt: graced.expiresAt,
                        sessionId: graced.sessionId,
                        clientType: graced.clientType,
                        user: toSessionUser(user),
                    },
                }
            }
        }

        const existing = await adapter.findSessionByRefreshTokenHash(oldHash)
        if (!existing) {
            return { ok: false, message: "Invalid or expired refresh token" }
        }

        // Reuse detection: if an already-revoked token is presented outside the grace window, revoke the entire family!
        if (existing.revokedAt) {
            const revokedIds = await adapter.revokeSessionsByFamilyId(existing.familyId, new Date())
            await Promise.all(
                revokedIds.map((sid) => emitRevoked({ type: "session", sid })),
            )
            return { ok: false, message: "Refresh token reuse detected; session revoked" }
        }

        if (existing.expiresAt.getTime() <= Date.now()) {
            await adapter.updateSession(existing.id, { revokedAt: new Date() })
            return { ok: false, message: "Refresh token expired" }
        }

        const user = await adapter.findUserById(existing.userId)
        if (!user || user.disabled) {
            await adapter.updateSession(existing.id, { revokedAt: new Date() })
            return { ok: false, message: "Account disabled or not found" }
        }

        const clientType = (existing.clientType as ClientType) || "web"
        const rtTtl = getRefreshTtlForClient(clientType)
        const now = new Date()
        const newRefreshToken = generateRefreshToken(tokenConfig)
        const newRefreshHash = sha256Hex(newRefreshToken)

        // Rotate the refresh token in-place on the existing session row (no stray revoked copies)
        const updatedSession = await adapter.updateSession(existing.id, {
            refreshTokenHash: newRefreshHash,
            deviceName: meta.deviceName ?? existing.deviceName,
            userAgent: meta.userAgent ?? existing.userAgent,
            ipAddress: meta.ipAddress ?? existing.ipAddress,
            lastActiveAt: now,
            expiresAt: new Date(now.getTime() + rtTtl * 1000),
            revokedAt: null,
        })
        if (!updatedSession) {
            return { ok: false, message: "Invalid or expired refresh token" }
        }

        const minted = await mintAccessToken({
            user,
            sessionId: updatedSession.id,
            authMethods: existing.authMethods,
            authTimeSeconds: Math.floor(existing.lastAuthenticatedAt.getTime() / 1000),
        })

        const gracePayload: GraceRotationResult = {
            accessToken: minted.accessToken,
            refreshToken: newRefreshToken,
            accessTtlSeconds: minted.ttlSeconds,
            refreshTtlSeconds: rtTtl,
            expiresAt: minted.expiresAt,
            sessionId: updatedSession.id,
            clientType,
            userId: user.id,
        }
        await store.setJson(`rt:grace:${oldHash}`, gracePayload, REFRESH_GRACE_TTL_SECONDS)

        return {
            ok: true,
            data: {
                accessToken: minted.accessToken,
                refreshToken: newRefreshToken,
                accessTtlSeconds: minted.ttlSeconds,
                refreshTtlSeconds: rtTtl,
                expiresAt: minted.expiresAt,
                sessionId: updatedSession.id,
                clientType,
                user: toSessionUser(user),
            },
        }
    }

    async function logoutSession(sessionId: string | null, refreshToken?: string | null): Promise<void> {
        const now = new Date()
        if (sessionId) {
            await adapter.updateSession(sessionId, { revokedAt: now })
            await emitRevoked({ type: "session", sid: sessionId })
        }
        if (refreshToken && refreshToken.startsWith(tokenConfig.refreshPrefix)) {
            const s = await adapter.findSessionByRefreshTokenHash(sha256Hex(refreshToken))
            if (s && !s.revokedAt) {
                await adapter.updateSession(s.id, { revokedAt: now })
                await emitRevoked({ type: "session", sid: s.id })
            }
        }
    }

    async function listSessions(userId: string): Promise<SessionDto[]> {
        const rows = await adapter.listUserSessions(userId)
        return rows.map(serializeSession)
    }

    async function revokeSessionById(userId: string, sessionId: string): Promise<boolean> {
        const session = await adapter.findSessionById(sessionId)
        if (!session || session.userId !== userId || session.revokedAt) return false
        await adapter.updateSession(sessionId, { revokedAt: new Date() })
        await emitRevoked({ type: "session", sid: sessionId })
        return true
    }

    async function revokeAllOtherSessions(userId: string, currentSessionId?: string | null): Promise<number> {
        const ids = await adapter.revokeUserSessions(
            userId,
            new Date(),
            currentSessionId ?? undefined,
        )
        await Promise.all(ids.map((sid) => emitRevoked({ type: "session", sid })))
        return ids.length
    }

    async function changePassword(
        userId: string,
        currentPassword: string,
        newPassword: string,
        currentSessionId?: string | null,
    ): Promise<{ ok: true } | { ok: false; code: "UNAUTHORIZED" | "BAD_REQUEST"; message: string }> {
        const user = await adapter.findUserById(userId)
        if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
            return { ok: false, code: "UNAUTHORIZED", message: "Current password is incorrect" }
        }
        const pwErr = validatePasswordStrength(newPassword)
        if (pwErr) return { ok: false, code: "BAD_REQUEST", message: pwErr }

        const nextHash = await hashPassword(newPassword)
        const nextSecVer = user.securityVersion + 1
        const rewrapped = rewrapUserPqePrivateKey(user.privateKey, currentPassword, newPassword)

        await adapter.updateUser(userId, {
            passwordHash: nextHash,
            passwordChangedAt: new Date(),
            securityVersion: nextSecVer,
            ...(rewrapped ? { privateKey: rewrapped.privateKey, keyVersion: rewrapped.keyVersion } : {}),
        })

        // Revoke all other sessions and enforce new securityVersion immediately
        const revokedIds = await adapter.revokeUserSessions(
            userId,
            new Date(),
            currentSessionId ?? undefined,
        )
        await Promise.all(revokedIds.map((sid) => emitRevoked({ type: "session", sid })))
        await emitRevoked({
            type: "user",
            userId,
            securityVersion: nextSecVer,
        })

        return { ok: true }
    }

    return {
        emitRevoked,
        mintAccessToken,
        issueSession,
        checkAvailability,
        register,
        login,
        getMfaTicket,
        completeMfaTicket,
        refreshSession,
        logoutSession,
        listSessions,
        revokeSessionById,
        revokeAllOtherSessions,
        changePassword,
    }
}

export type AuthService = ReturnType<typeof createAuthService>
