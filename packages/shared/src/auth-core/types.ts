import type { RedisClient } from "bun"
import type { Logger } from "@logtape/logtape"

export type AuthKind = "session" | "apiKey" | "oauth" | "service" | null

export type ClientType = "web" | "extension" | "mobile" | "desktop" | "tv"

export type MfaMethod = "passkey" | "totp" | "email" | "backup"

export type SigningAlgorithm = "ES256" | "EdDSA" | "RS256"

export type SigningKeyStatus = "active" | "verify_only" | "revoked"

export interface SessionUser {
    id: string
    username: string
    email: string
    emailVerified: boolean
    displayName: string | null
    avatarUrl: string | null
    totpEnabled: boolean
    emailMfaEnabled: boolean
    securityVersion: number
}

export interface AuthSession {
    valid: boolean
    kind: AuthKind
    user: SessionUser | null
    sessionId: string | null
    apiKeyId: string | null
    clientId: string | null
    isService: boolean
    scopes: string[]
    roles: string[]
    permissions: string[]
    amr: string[]
    authTime: number | null
}

export interface TokenPrefixConfig {
    /** Namespace prefix used in token identifiers and default cookie names. Default: "eleuthia". */
    namespace: string
    /** Access JWT prefix. Default: `${namespace}_tk-` */
    accessPrefix: string
    /** Refresh token prefix. Default: `${namespace}_rft-` */
    refreshPrefix: string
    /** API key prefix. Default: `${namespace}_k-` */
    apiKeyPrefix: string
    /** Access cookie name. Default: `${namespace}_access` */
    accessCookieName: string
    /** Refresh cookie name. Default: `${namespace}_refresh` */
    refreshCookieName: string
}

export interface JwkEntry {
    kty: string
    kid: string
    use?: string
    alg?: string
    crv?: string
    x?: string
    y?: string
    n?: string
    e?: string
    [key: string]: unknown
}

export interface SigningKeyRecord {
    id: string
    kid: string
    alg: SigningAlgorithm
    publicJwk: JwkEntry
    privateKeyEnc: string
    status: SigningKeyStatus
    rotatedAt: Date | null
    createdAt: Date
}

export interface AccessTokenClaims {
    iss: string
    sub: string
    aud?: string | string[]
    sid?: string
    cid?: string
    ver?: number
    amr?: string[]
    auth_time?: number
    scope?: string
    roles?: string[]
    permissions?: string[]
    preferred_username?: string
    email?: string
    email_verified?: boolean
    name?: string
    picture?: string
    jti?: string
    iat: number
    exp: number
    typ?: string
    [key: string]: unknown
}

export interface VerifiedApiKeyResult {
    valid: boolean
    apiKeyId: string | null
    user: SessionUser | null
    scopes: string[]
    allowedApps: string[]
    roles: string[]
    permissions: string[]
    expiresAt: string | null
}

export interface DiscoveryLike {
    isDirectPeerRequest(request: Request): boolean
    appClient: {
        fetch<T = unknown>(
            appId: string,
            path: string,
            init?: {
                method?: string
                body?: RequestInit["body"]
                query?: Record<string, string | number | boolean | undefined>
                headers?: Record<string, string>
                timeoutMs?: number
            },
        ): Promise<{
            ok: boolean
            available: boolean
            status: number
            data: T | null
            error: unknown
        }>
        emit<T = unknown>(topic: string, payload: T): Promise<unknown>
        on<T = unknown>(topic: string, handler: (payload: T) => void | Promise<void>): unknown
    }
}

export interface SharedAuthInfra {
    redis?: RedisClient | null
    discovery?: DiscoveryLike | null
    logger?: Logger
}

export interface RevokedEventPayload {
    type: "session" | "user" | "all_user_sessions"
    sid?: string
    userId?: string
    securityVersion?: number
    ttlSeconds?: number
}

export interface ApiKeyRevokedEventPayload {
    apiKeyId: string
    publicId: string
}

export const AUTH_EVENT_REVOKED = "auth.revoked"
export const AUTH_EVENT_API_KEY_REVOKED = "auth.apikey.revoked"
