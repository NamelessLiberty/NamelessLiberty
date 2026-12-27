import {
    AUTH_EVENT_API_KEY_REVOKED,
    AUTH_EVENT_REVOKED,
    type ApiKeyRevokedEventPayload,
    type DiscoveryLike,
    type EphemeralStore,
    type RevokedEventPayload,
    type VerifiedApiKeyResult,
} from "../auth-core/index.ts"

const REVOKED_SID_PREFIX = "revoked:sid:"
const USER_SECVER_PREFIX = "user:secver:"
const API_KEY_CACHE_PREFIX = "cache:apikey:"

interface LocalRevokedEntry {
    expiresAt: number
}

interface LocalApiKeyEntry {
    result: VerifiedApiKeyResult
    expiresAt: number
}

/**
 * Tracks session revocations, user securityVersion bumps, and cached API key
 * verifications using shared Redis (`EphemeralStore`) plus an in-memory cache
 * kept synchronized in real time via `discovery.appClient.on(...)` events.
 */
export class SessionRevocationCache {
    private readonly store: EphemeralStore
    private readonly revokedSids = new Map<string, LocalRevokedEntry>()
    private readonly userMinSecVer = new Map<string, { version: number; expiresAt: number }>()
    private readonly apiKeyCache = new Map<string, LocalApiKeyEntry>()
    private readonly apiKeyPublicIdIndex = new Map<string, string>()

    constructor(options: { store: EphemeralStore; discovery?: DiscoveryLike | null }) {
        this.store = options.store

        if (options.discovery) {
            options.discovery.appClient.on<RevokedEventPayload>(AUTH_EVENT_REVOKED, (payload) => {
                this.handleRevokedEvent(payload)
            })
            options.discovery.appClient.on<ApiKeyRevokedEventPayload>(
                AUTH_EVENT_API_KEY_REVOKED,
                (payload) => {
                    this.invalidateApiKeyByPublicId(payload.publicId)
                },
            )
        }
    }

    handleRevokedEvent(payload: RevokedEventPayload): void {
        const ttlMs = Math.max(60, payload.ttlSeconds ?? 960) * 1000
        const expiresAt = Date.now() + ttlMs

        if (payload.type === "session" && payload.sid) {
            this.revokedSids.set(payload.sid, { expiresAt })
        } else if (
            (payload.type === "user" || payload.type === "all_user_sessions") &&
            payload.userId &&
            typeof payload.securityVersion === "number"
        ) {
            const existing = this.userMinSecVer.get(payload.userId)
            if (!existing || payload.securityVersion > existing.version) {
                this.userMinSecVer.set(payload.userId, {
                    version: payload.securityVersion,
                    expiresAt,
                })
            }
        }
    }

    async markSessionRevoked(sid: string, ttlSeconds = 960): Promise<void> {
        const expiresAt = Date.now() + Math.max(1, ttlSeconds) * 1000
        this.revokedSids.set(sid, { expiresAt })
        await this.store.setString(`${REVOKED_SID_PREFIX}${sid}`, "1", ttlSeconds)
    }

    async markUserSecurityVersion(
        userId: string,
        securityVersion: number,
        ttlSeconds = 960,
    ): Promise<void> {
        const expiresAt = Date.now() + Math.max(1, ttlSeconds) * 1000
        const existing = this.userMinSecVer.get(userId)
        if (!existing || securityVersion > existing.version) {
            this.userMinSecVer.set(userId, { version: securityVersion, expiresAt })
        }
        await this.store.setString(
            `${USER_SECVER_PREFIX}${userId}`,
            String(securityVersion),
            ttlSeconds,
        )
    }

    async isSessionRevoked(sid: string): Promise<boolean> {
        const local = this.revokedSids.get(sid)
        if (local) {
            if (local.expiresAt > Date.now()) return true
            this.revokedSids.delete(sid)
        }
        const raw = await this.store.getString(`${REVOKED_SID_PREFIX}${sid}`)
        if (raw === "1") {
            this.revokedSids.set(sid, { expiresAt: Date.now() + 60_000 })
            return true
        }
        return false
    }

    async isSecurityVersionRevoked(userId: string, tokenVersion: number): Promise<boolean> {
        const local = this.userMinSecVer.get(userId)
        if (local) {
            if (local.expiresAt > Date.now()) {
                if (tokenVersion < local.version) return true
            } else {
                this.userMinSecVer.delete(userId)
            }
        }
        const raw = await this.store.getString(`${USER_SECVER_PREFIX}${userId}`)
        if (raw !== null) {
            const minVer = Number(raw)
            if (Number.isFinite(minVer)) {
                this.userMinSecVer.set(userId, {
                    version: minVer,
                    expiresAt: Date.now() + 60_000,
                })
                if (tokenVersion < minVer) return true
            }
        }
        return false
    }

    async getCachedApiKey(cacheKey: string): Promise<VerifiedApiKeyResult | null> {
        const local = this.apiKeyCache.get(cacheKey)
        if (local) {
            if (local.expiresAt > Date.now()) return local.result
            this.apiKeyCache.delete(cacheKey)
        }
        const stored = await this.store.getJson<VerifiedApiKeyResult>(
            `${API_KEY_CACHE_PREFIX}${cacheKey}`,
        )
        if (stored) {
            this.apiKeyCache.set(cacheKey, {
                result: stored,
                expiresAt: Date.now() + 30_000,
            })
        }
        return stored
    }

    async setCachedApiKey(
        cacheKey: string,
        publicId: string,
        result: VerifiedApiKeyResult,
        ttlSeconds = 60,
    ): Promise<void> {
        this.apiKeyCache.set(cacheKey, {
            result,
            expiresAt: Date.now() + ttlSeconds * 1000,
        })
        this.apiKeyPublicIdIndex.set(publicId, cacheKey)
        await this.store.setJson(`${API_KEY_CACHE_PREFIX}${cacheKey}`, result, ttlSeconds)
    }

    invalidateApiKeyByPublicId(publicId: string): void {
        const cacheKey = this.apiKeyPublicIdIndex.get(publicId)
        if (cacheKey) {
            this.apiKeyCache.delete(cacheKey)
            this.apiKeyPublicIdIndex.delete(publicId)
            void this.store.del(`${API_KEY_CACHE_PREFIX}${cacheKey}`)
        }
    }
}
