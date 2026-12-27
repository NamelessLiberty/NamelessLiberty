import {
    AUTH_EVENT_API_KEY_REVOKED,
    generateApiKey,
    generateHexId,
    normalizeAppId,
    parseApiKey,
    safeEqual,
    sha256Hex,
    type ApiKeyRevokedEventPayload,
    type DiscoveryLike,
    type TokenPrefixConfig,
    type VerifiedApiKeyResult,
} from "../../auth-core/index.ts"
import type { SessionRevocationCache } from "../../session/index.ts"
import { toSessionUser, type AuthStorageAdapter, type StoredApiKeyRecord } from "../adapter.ts"
import type { RolesService } from "./roles.service.ts"

export interface ApiKeyDto {
    id: string
    name: string
    publicId: string
    prefixPreview: string
    scopes: string[]
    allowedApps: string[]
    disabled: boolean
    expiresAt: string | null
    lastUsedAt: string | null
    createdAt: string
}

function serializeApiKey(row: StoredApiKeyRecord, tokenConfig: TokenPrefixConfig): ApiKeyDto {
    return {
        id: row.id,
        name: row.name,
        publicId: row.publicId,
        prefixPreview: `${tokenConfig.apiKeyPrefix}${row.publicId}...`,
        scopes: [...row.scopes],
        allowedApps: [...row.allowedApps],
        disabled: row.disabled,
        expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
        lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
        createdAt: row.createdAt.toISOString(),
    }
}

export function createApiKeysService(options: {
    adapter: AuthStorageAdapter
    rolesService: RolesService
    tokenConfig: TokenPrefixConfig
    revocationCache: SessionRevocationCache
    discovery?: DiscoveryLike | null
}) {
    const { adapter, rolesService, tokenConfig, revocationCache, discovery } = options

    async function broadcastRevoked(apiKeyId: string, publicId: string): Promise<void> {
        revocationCache.invalidateApiKeyByPublicId(publicId)
        if (discovery) {
            await discovery.appClient
                .emit<ApiKeyRevokedEventPayload>(AUTH_EVENT_API_KEY_REVOKED, {
                    apiKeyId,
                    publicId,
                })
                .catch(() => {})
        }
    }

    async function listKeys(userId: string): Promise<ApiKeyDto[]> {
        const rows = await adapter.listUserApiKeys(userId)
        return rows.map((r) => serializeApiKey(r, tokenConfig))
    }

    async function createKey(
        userId: string,
        input: {
            name: string
            scopes?: readonly string[]
            allowedApps?: readonly string[]
            expiresAt?: string | null
        },
    ): Promise<{ apiKey: ApiKeyDto; secretKey: string }> {
        const generated = generateApiKey(tokenConfig)
        const scopes = [...new Set((input.scopes ?? []).map((s) => s.trim()).filter(Boolean))]
        const allowedApps = [
            ...new Set(
                (input.allowedApps ?? [])
                    .map((a) => normalizeAppId(a))
                    .filter((a): a is string => a !== null),
            ),
        ]
        const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null

        const row = await adapter.createApiKey({
            id: generateHexId(),
            userId,
            name: input.name.trim(),
            publicId: generated.publicId,
            secretHash: generated.secretHash,
            scopes,
            allowedApps,
            disabled: false,
            expiresAt: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : null,
            lastUsedAt: null,
            lastUsedIp: null,
        })

        return {
            apiKey: serializeApiKey(row, tokenConfig),
            secretKey: generated.fullKey,
        }
    }

    async function updateKey(
        userId: string,
        keyId: string,
        input: {
            name?: string
            scopes?: readonly string[]
            allowedApps?: readonly string[]
            disabled?: boolean
            expiresAt?: string | null
        },
    ): Promise<ApiKeyDto | null> {
        const existing = await adapter.findApiKeyById(keyId)
        if (!existing || existing.userId !== userId) return null

        const nextExpiresAt =
            input.expiresAt === undefined
                ? existing.expiresAt
                : input.expiresAt
                  ? new Date(input.expiresAt)
                  : null

        const updated = await adapter.updateApiKey(keyId, {
            ...(input.name !== undefined ? { name: input.name.trim() } : {}),
            ...(input.scopes !== undefined
                ? { scopes: [...new Set(input.scopes.map((s) => s.trim()).filter(Boolean))] }
                : {}),
            ...(input.allowedApps !== undefined
                ? {
                      allowedApps: [
                          ...new Set(
                              input.allowedApps
                                  .map((a) => normalizeAppId(a))
                                  .filter((a): a is string => a !== null),
                          ),
                      ],
                  }
                : {}),
            ...(input.disabled !== undefined ? { disabled: input.disabled } : {}),
            expiresAt: nextExpiresAt && !Number.isNaN(nextExpiresAt.getTime()) ? nextExpiresAt : null,
        })
        if (!updated) return null

        await broadcastRevoked(updated.id, updated.publicId)
        return serializeApiKey(updated, tokenConfig)
    }

    async function deleteKey(userId: string, keyId: string): Promise<boolean> {
        const existing = await adapter.findApiKeyById(keyId)
        if (!existing || existing.userId !== userId) return false
        const deleted = await adapter.deleteApiKey(keyId)
        if (deleted) {
            await broadcastRevoked(existing.id, existing.publicId)
        }
        return deleted
    }

    async function verifyKey(
        fullKey: string,
        appIdRaw?: string | null,
        clientIp?: string | null,
    ): Promise<VerifiedApiKeyResult> {
        const invalid: VerifiedApiKeyResult = {
            valid: false,
            apiKeyId: null,
            user: null,
            scopes: [],
            allowedApps: [],
            roles: [],
            permissions: [],
            expiresAt: null,
        }

        const parsed = parseApiKey(fullKey, tokenConfig)
        if (!parsed) return invalid

        const row = await adapter.findApiKeyByPublicId(parsed.publicId)
        if (!row || row.disabled) return invalid
        if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return invalid
        if (!safeEqual(sha256Hex(parsed.secret), row.secretHash)) return invalid

        const appId = normalizeAppId(appIdRaw)
        if (
            appId &&
            row.allowedApps.length > 0 &&
            !row.allowedApps.includes("*") &&
            !row.allowedApps.includes(appId)
        ) {
            return invalid
        }

        const user = await adapter.findUserById(row.userId)
        if (!user || user.disabled) return invalid

        void adapter
            .updateApiKey(row.id, {
                lastUsedAt: new Date(),
                ...(clientIp ? { lastUsedIp: clientIp } : {}),
            })
            .catch(() => {})

        const access = await rolesService.getUserAccess(user.id, appId)
        return {
            valid: true,
            apiKeyId: row.id,
            user: toSessionUser(user),
            scopes: [...row.scopes],
            allowedApps: [...row.allowedApps],
            roles: access.roles,
            permissions: access.permissions,
            expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
        }
    }

    return {
        listKeys,
        createKey,
        updateKey,
        deleteKey,
        verifyKey,
    }
}

export type ApiKeysService = ReturnType<typeof createApiKeysService>
