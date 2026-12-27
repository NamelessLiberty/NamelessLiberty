import { generateHexId, type SigningKeyRecord, type SigningKeyStatus, type SigningKeyStorage } from "../auth-core/index.ts"

export interface OAuthClientRecord {
    id: string
    clientId: string
    clientSecretHash: string | null
    name: string
    description: string | null
    logoUri: string | null
    redirectUris: string[]
    postLogoutRedirectUris: string[]
    grantTypes: string[]
    allowedScopes: string[]
    isPublic: boolean
    isFirstParty: boolean
    ownerId: string | null
    createdAt: Date
    updatedAt: Date
}

export interface OAuthConsentRecord {
    id: string
    userId: string
    clientId: string
    scopes: string[]
    createdAt: Date
    updatedAt: Date
}

export interface OAuthRefreshTokenRecord {
    id: string
    familyId: string
    tokenHash: string
    clientId: string
    userId: string
    scopes: string[]
    sessionId: string | null
    expiresAt: Date
    revokedAt: Date | null
    replacedByHash: string | null
    createdAt: Date
}

export interface OidcUserClaims {
    sub: string
    preferred_username: string
    email?: string
    email_verified?: boolean
    name?: string
    picture?: string
    roles?: string[]
    permissions?: string[]
    securityVersion?: number
}

export interface OidcStorageAdapter {
    // Clients
    findClientByClientId(clientId: string): Promise<OAuthClientRecord | null>
    listClientsByOwner(ownerId: string): Promise<OAuthClientRecord[]>
    createClient(
        data: Omit<OAuthClientRecord, "createdAt" | "updatedAt">,
    ): Promise<OAuthClientRecord>
    updateClient(
        clientId: string,
        data: Partial<Omit<OAuthClientRecord, "id" | "clientId" | "createdAt" | "updatedAt">>,
    ): Promise<OAuthClientRecord | null>
    deleteClient(clientId: string): Promise<boolean>

    // Consents
    findConsent(userId: string, clientId: string): Promise<OAuthConsentRecord | null>
    upsertConsent(userId: string, clientId: string, scopes: string[]): Promise<OAuthConsentRecord>

    // Refresh tokens
    createRefreshToken(
        data: Omit<OAuthRefreshTokenRecord, "createdAt">,
    ): Promise<OAuthRefreshTokenRecord>
    findRefreshTokenByHash(tokenHash: string): Promise<OAuthRefreshTokenRecord | null>
    revokeRefreshToken(id: string, revokedAt: Date, replacedByHash?: string | null): Promise<void>
    revokeRefreshTokenFamily(familyId: string, revokedAt: Date): Promise<void>

    // User claims lookup
    getUserClaims(userId: string, clientId: string): Promise<OidcUserClaims | null>

    // Optional signing key storage (only used when eleuthiaOidc is mounted standalone without shared keyManager)
    signingKeys?: SigningKeyStorage
}

export class InMemoryOidcStorageAdapter implements OidcStorageAdapter {
    clients = new Map<string, OAuthClientRecord>()
    consents = new Map<string, OAuthConsentRecord>()
    refreshTokens = new Map<string, OAuthRefreshTokenRecord>()
    keys = new Map<string, SigningKeyRecord>()
    private readonly claimsProvider?: (userId: string, clientId: string) => Promise<OidcUserClaims | null>

    constructor(claimsProvider?: (userId: string, clientId: string) => Promise<OidcUserClaims | null>) {
        this.claimsProvider = claimsProvider
    }

    signingKeys: SigningKeyStorage = {
        listSigningKeys: async () => [...this.keys.values()],
        saveSigningKey: async (record) => {
            this.keys.set(record.kid, { ...record })
            return record
        },
        updateSigningKeyStatus: async (kid, status: SigningKeyStatus, rotatedAt) => {
            const existing = this.keys.get(kid)
            if (existing) {
                existing.status = status
                if (rotatedAt !== undefined) existing.rotatedAt = rotatedAt
            }
        },
    }

    async findClientByClientId(clientId: string) {
        return this.clients.get(clientId) ?? null
    }
    async listClientsByOwner(ownerId: string) {
        return [...this.clients.values()].filter((c) => c.ownerId === ownerId)
    }
    async createClient(data: Omit<OAuthClientRecord, "createdAt" | "updatedAt">) {
        const now = new Date()
        const rec: OAuthClientRecord = {
            ...data,
            redirectUris: [...data.redirectUris],
            postLogoutRedirectUris: [...data.postLogoutRedirectUris],
            grantTypes: [...data.grantTypes],
            allowedScopes: [...data.allowedScopes],
            createdAt: now,
            updatedAt: now,
        }
        this.clients.set(rec.clientId, rec)
        return rec
    }
    async updateClient(
        clientId: string,
        data: Partial<Omit<OAuthClientRecord, "id" | "clientId" | "createdAt" | "updatedAt">>,
    ) {
        const existing = this.clients.get(clientId)
        if (!existing) return null
        const updated: OAuthClientRecord = {
            ...existing,
            ...data,
            redirectUris: data.redirectUris ? [...data.redirectUris] : [...existing.redirectUris],
            postLogoutRedirectUris: data.postLogoutRedirectUris
                ? [...data.postLogoutRedirectUris]
                : [...existing.postLogoutRedirectUris],
            grantTypes: data.grantTypes ? [...data.grantTypes] : [...existing.grantTypes],
            allowedScopes: data.allowedScopes ? [...data.allowedScopes] : [...existing.allowedScopes],
            updatedAt: new Date(),
        }
        this.clients.set(clientId, updated)
        return updated
    }
    async deleteClient(clientId: string) {
        return this.clients.delete(clientId)
    }

    async findConsent(userId: string, clientId: string) {
        return this.consents.get(`${userId}:${clientId}`) ?? null
    }
    async upsertConsent(userId: string, clientId: string, scopes: string[]) {
        const key = `${userId}:${clientId}`
        const existing = this.consents.get(key)
        const now = new Date()
        const rec: OAuthConsentRecord = existing
            ? { ...existing, scopes: [...new Set([...existing.scopes, ...scopes])], updatedAt: now }
            : { id: generateHexId(), userId, clientId, scopes: [...new Set(scopes)], createdAt: now, updatedAt: now }
        this.consents.set(key, rec)
        return rec
    }

    async createRefreshToken(data: Omit<OAuthRefreshTokenRecord, "createdAt">) {
        const rec: OAuthRefreshTokenRecord = { ...data, scopes: [...data.scopes], createdAt: new Date() }
        this.refreshTokens.set(rec.tokenHash, rec)
        return rec
    }
    async findRefreshTokenByHash(tokenHash: string) {
        return this.refreshTokens.get(tokenHash) ?? null
    }
    async revokeRefreshToken(id: string, revokedAt: Date, replacedByHash?: string | null) {
        for (const rt of this.refreshTokens.values()) {
            if (rt.id === id) {
                rt.revokedAt = revokedAt
                if (replacedByHash !== undefined) rt.replacedByHash = replacedByHash
                return
            }
        }
    }
    async revokeRefreshTokenFamily(familyId: string, revokedAt: Date) {
        for (const rt of this.refreshTokens.values()) {
            if (rt.familyId === familyId && !rt.revokedAt) {
                rt.revokedAt = revokedAt
            }
        }
    }

    async getUserClaims(userId: string, clientId: string) {
        if (this.claimsProvider) return this.claimsProvider(userId, clientId)
        return null
    }
}
