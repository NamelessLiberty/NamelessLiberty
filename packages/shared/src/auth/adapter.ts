import {
    generateHexId,
    type JwkEntry,
    type SessionUser,
    type SigningKeyRecord,
    type SigningKeyStatus,
    type SigningKeyStorage,
} from "../auth-core/index.ts"

export interface StoredUserRecord {
    id: string
    username: string
    email: string
    emailVerified: boolean
    displayName: string | null
    avatarUrl: string | null
    passwordHash: string
    passwordChangedAt: Date | null
    securityVersion: number
    disabled: boolean
    publicKey: string
    privateKey: string
    keyVersion: number
    totpSecretEnc: string | null
    totpEnabled: boolean
    emailMfaEnabled: boolean
    backupCodeHashes: string[]
    createdAt: Date
    updatedAt: Date
}

export interface StoredSessionRecord {
    id: string
    userId: string
    familyId: string
    refreshTokenHash: string
    clientType: string
    deviceName: string | null
    userAgent: string | null
    ipAddress: string | null
    authMethods: string[]
    lastAuthenticatedAt: Date
    lastActiveAt: Date
    expiresAt: Date
    revokedAt: Date | null
    createdAt: Date
}

export interface StoredPasskeyRecord {
    id: string
    userId: string
    credentialId: string
    publicKey: string
    counter: number
    transports: string[]
    deviceType: string | null
    backedUp: boolean
    aaguid: string | null
    name: string
    lastUsedAt: Date | null
    createdAt: Date
}

export interface StoredApiKeyRecord {
    id: string
    userId: string
    name: string
    publicId: string
    secretHash: string
    scopes: string[]
    allowedApps: string[]
    disabled: boolean
    expiresAt: Date | null
    lastUsedAt: Date | null
    lastUsedIp: string | null
    createdAt: Date
}

export interface StoredRoleRecord {
    id: string
    appId: string | null
    name: string
    description: string | null
    permissions: string[]
    createdAt: Date
    updatedAt: Date
}

export interface StoredUserRoleRecord {
    id: string
    userId: string
    roleId: string
    appId: string | null
    createdAt: Date
}

export interface AuthStorageAdapter extends SigningKeyStorage {
    // Users
    findUserById(id: string): Promise<StoredUserRecord | null>
    findUserByUsername(username: string): Promise<StoredUserRecord | null>
    findUserByEmail(email: string): Promise<StoredUserRecord | null>
    createUser(
        data: Omit<StoredUserRecord, "createdAt" | "updatedAt">,
    ): Promise<StoredUserRecord>
    updateUser(
        id: string,
        data: Partial<Omit<StoredUserRecord, "id" | "createdAt" | "updatedAt">>,
    ): Promise<StoredUserRecord | null>

    // Sessions
    createSession(
        data: Omit<StoredSessionRecord, "createdAt">,
    ): Promise<StoredSessionRecord>
    findSessionById(id: string): Promise<StoredSessionRecord | null>
    findSessionByRefreshTokenHash(hash: string): Promise<StoredSessionRecord | null>
    listUserSessions(userId: string): Promise<StoredSessionRecord[]>
    updateSession(
        id: string,
        data: Partial<Omit<StoredSessionRecord, "id" | "userId" | "createdAt">>,
    ): Promise<StoredSessionRecord | null>
    revokeSessionsByFamilyId(familyId: string, revokedAt: Date): Promise<string[]>
    revokeUserSessions(userId: string, revokedAt: Date, exceptSessionId?: string): Promise<string[]>

    // Passkeys
    listUserPasskeys(userId: string): Promise<StoredPasskeyRecord[]>
    findPasskeyByCredentialId(credentialId: string): Promise<StoredPasskeyRecord | null>
    findPasskeyById(id: string): Promise<StoredPasskeyRecord | null>
    createPasskey(data: Omit<StoredPasskeyRecord, "createdAt">): Promise<StoredPasskeyRecord>
    updatePasskey(
        id: string,
        data: Partial<Omit<StoredPasskeyRecord, "id" | "userId" | "credentialId" | "createdAt">>,
    ): Promise<StoredPasskeyRecord | null>
    deletePasskey(id: string): Promise<boolean>

    // API Keys
    listUserApiKeys(userId: string): Promise<StoredApiKeyRecord[]>
    findApiKeyByPublicId(publicId: string): Promise<StoredApiKeyRecord | null>
    findApiKeyById(id: string): Promise<StoredApiKeyRecord | null>
    createApiKey(data: Omit<StoredApiKeyRecord, "createdAt">): Promise<StoredApiKeyRecord>
    updateApiKey(
        id: string,
        data: Partial<Omit<StoredApiKeyRecord, "id" | "userId" | "publicId" | "secretHash" | "createdAt">>,
    ): Promise<StoredApiKeyRecord | null>
    deleteApiKey(id: string): Promise<boolean>

    // Roles & Permissions
    listRoles(appId?: string | null): Promise<StoredRoleRecord[]>
    findRoleById(id: string): Promise<StoredRoleRecord | null>
    findRoleByScopeAndName(appId: string | null, name: string): Promise<StoredRoleRecord | null>
    createRole(
        data: Omit<StoredRoleRecord, "createdAt" | "updatedAt">,
    ): Promise<StoredRoleRecord>
    updateRole(
        id: string,
        data: Partial<Omit<StoredRoleRecord, "id" | "appId" | "createdAt" | "updatedAt">>,
    ): Promise<StoredRoleRecord | null>
    deleteRole(id: string): Promise<boolean>
    listUserRoleAssignments(userId: string): Promise<StoredUserRoleRecord[]>
    assignUserRole(userId: string, roleId: string, appId: string | null): Promise<boolean>
    removeUserRole(userId: string, roleId: string): Promise<boolean>
}

export interface AuthEmailSender {
    sendMfaCode(params: { to: string; code: string; expiresMinutes: number; username: string }): Promise<void>
}

export function toSessionUser(user: StoredUserRecord): SessionUser {
    return {
        id: user.id,
        username: user.username,
        email: user.email,
        emailVerified: user.emailVerified,
        displayName: user.displayName,
        avatarUrl: user.avatarUrl,
        totpEnabled: user.totpEnabled,
        emailMfaEnabled: user.emailMfaEnabled,
        securityVersion: user.securityVersion,
    }
}

/**
 * In-memory `AuthStorageAdapter` for unit tests and zero-DB standalone demos.
 */
export class InMemoryAuthStorageAdapter implements AuthStorageAdapter {
    users = new Map<string, StoredUserRecord>()
    sessions = new Map<string, StoredSessionRecord>()
    passkeys = new Map<string, StoredPasskeyRecord>()
    apiKeys = new Map<string, StoredApiKeyRecord>()
    signingKeys = new Map<string, SigningKeyRecord>()
    roles = new Map<string, StoredRoleRecord>()
    userRoles = new Map<string, StoredUserRoleRecord>()

    async findUserById(id: string) {
        return this.users.get(id) ?? null
    }
    async findUserByUsername(username: string) {
        const lower = username.toLowerCase()
        for (const u of this.users.values()) {
            if (u.username.toLowerCase() === lower) return u
        }
        return null
    }
    async findUserByEmail(email: string) {
        const lower = email.toLowerCase()
        for (const u of this.users.values()) {
            if (u.email.toLowerCase() === lower) return u
        }
        return null
    }
    async createUser(data: Omit<StoredUserRecord, "createdAt" | "updatedAt">) {
        const now = new Date()
        const rec: StoredUserRecord = { ...data, backupCodeHashes: [...data.backupCodeHashes], createdAt: now, updatedAt: now }
        this.users.set(rec.id, rec)
        return rec
    }
    async updateUser(id: string, data: Partial<Omit<StoredUserRecord, "id" | "createdAt" | "updatedAt">>) {
        const existing = this.users.get(id)
        if (!existing) return null
        const updated: StoredUserRecord = {
            ...existing,
            ...data,
            backupCodeHashes: data.backupCodeHashes ? [...data.backupCodeHashes] : [...existing.backupCodeHashes],
            updatedAt: new Date(),
        }
        this.users.set(id, updated)
        return updated
    }

    async createSession(data: Omit<StoredSessionRecord, "createdAt">) {
        const rec: StoredSessionRecord = { ...data, authMethods: [...data.authMethods], createdAt: new Date() }
        this.sessions.set(rec.id, rec)
        return rec
    }
    async findSessionById(id: string) {
        return this.sessions.get(id) ?? null
    }
    async findSessionByRefreshTokenHash(hash: string) {
        for (const s of this.sessions.values()) {
            if (s.refreshTokenHash === hash) return s
        }
        return null
    }
    async listUserSessions(userId: string) {
        return [...this.sessions.values()].filter((s) => s.userId === userId && !s.revokedAt)
    }
    async updateSession(id: string, data: Partial<Omit<StoredSessionRecord, "id" | "userId" | "createdAt">>) {
        const existing = this.sessions.get(id)
        if (!existing) return null
        const updated: StoredSessionRecord = {
            ...existing,
            ...data,
            authMethods: data.authMethods ? [...data.authMethods] : [...existing.authMethods],
        }
        this.sessions.set(id, updated)
        return updated
    }
    async revokeSessionsByFamilyId(familyId: string, revokedAt: Date) {
        const revokedIds: string[] = []
        for (const s of this.sessions.values()) {
            if (s.familyId === familyId && !s.revokedAt) {
                s.revokedAt = revokedAt
                revokedIds.push(s.id)
            }
        }
        return revokedIds
    }
    async revokeUserSessions(userId: string, revokedAt: Date, exceptSessionId?: string) {
        const revokedIds: string[] = []
        for (const s of this.sessions.values()) {
            if (s.userId === userId && !s.revokedAt && s.id !== exceptSessionId) {
                s.revokedAt = revokedAt
                revokedIds.push(s.id)
            }
        }
        return revokedIds
    }

    async listUserPasskeys(userId: string) {
        return [...this.passkeys.values()].filter((p) => p.userId === userId)
    }
    async findPasskeyByCredentialId(credentialId: string) {
        for (const p of this.passkeys.values()) {
            if (p.credentialId === credentialId) return p
        }
        return null
    }
    async findPasskeyById(id: string) {
        return this.passkeys.get(id) ?? null
    }
    async createPasskey(data: Omit<StoredPasskeyRecord, "createdAt">) {
        const rec: StoredPasskeyRecord = { ...data, transports: [...data.transports], createdAt: new Date() }
        this.passkeys.set(rec.id, rec)
        return rec
    }
    async updatePasskey(id: string, data: Partial<Omit<StoredPasskeyRecord, "id" | "userId" | "credentialId" | "createdAt">>) {
        const existing = this.passkeys.get(id)
        if (!existing) return null
        const updated: StoredPasskeyRecord = {
            ...existing,
            ...data,
            transports: data.transports ? [...data.transports] : [...existing.transports],
        }
        this.passkeys.set(id, updated)
        return updated
    }
    async deletePasskey(id: string) {
        return this.passkeys.delete(id)
    }

    async listUserApiKeys(userId: string) {
        return [...this.apiKeys.values()].filter((k) => k.userId === userId)
    }
    async findApiKeyByPublicId(publicId: string) {
        for (const k of this.apiKeys.values()) {
            if (k.publicId === publicId) return k
        }
        return null
    }
    async findApiKeyById(id: string) {
        return this.apiKeys.get(id) ?? null
    }
    async createApiKey(data: Omit<StoredApiKeyRecord, "createdAt">) {
        const rec: StoredApiKeyRecord = {
            ...data,
            scopes: [...data.scopes],
            allowedApps: [...data.allowedApps],
            createdAt: new Date(),
        }
        this.apiKeys.set(rec.id, rec)
        return rec
    }
    async updateApiKey(id: string, data: Partial<Omit<StoredApiKeyRecord, "id" | "userId" | "publicId" | "secretHash" | "createdAt">>) {
        const existing = this.apiKeys.get(id)
        if (!existing) return null
        const updated: StoredApiKeyRecord = {
            ...existing,
            ...data,
            scopes: data.scopes ? [...data.scopes] : [...existing.scopes],
            allowedApps: data.allowedApps ? [...data.allowedApps] : [...existing.allowedApps],
        }
        this.apiKeys.set(id, updated)
        return updated
    }
    async deleteApiKey(id: string) {
        return this.apiKeys.delete(id)
    }

    async listSigningKeys() {
        return [...this.signingKeys.values()]
    }
    async saveSigningKey(record: SigningKeyRecord) {
        const copy: SigningKeyRecord = { ...record, publicJwk: { ...record.publicJwk } as JwkEntry }
        this.signingKeys.set(copy.kid, copy)
        return copy
    }
    async updateSigningKeyStatus(kid: string, status: SigningKeyStatus, rotatedAt?: Date | null) {
        const existing = this.signingKeys.get(kid)
        if (!existing) return
        existing.status = status
        if (rotatedAt !== undefined) existing.rotatedAt = rotatedAt
    }

    async listRoles(appId?: string | null) {
        const all = [...this.roles.values()]
        if (appId === undefined) return all
        return all.filter((r) => r.appId === appId)
    }
    async findRoleById(id: string) {
        return this.roles.get(id) ?? null
    }
    async findRoleByScopeAndName(appId: string | null, name: string) {
        for (const r of this.roles.values()) {
            if (r.appId === appId && r.name === name) return r
        }
        return null
    }
    async createRole(data: Omit<StoredRoleRecord, "createdAt" | "updatedAt">) {
        const now = new Date()
        const rec: StoredRoleRecord = { ...data, permissions: [...data.permissions], createdAt: now, updatedAt: now }
        this.roles.set(rec.id, rec)
        return rec
    }
    async updateRole(id: string, data: Partial<Omit<StoredRoleRecord, "id" | "appId" | "createdAt" | "updatedAt">>) {
        const existing = this.roles.get(id)
        if (!existing) return null
        const updated: StoredRoleRecord = {
            ...existing,
            ...data,
            permissions: data.permissions ? [...data.permissions] : [...existing.permissions],
            updatedAt: new Date(),
        }
        this.roles.set(id, updated)
        return updated
    }
    async deleteRole(id: string) {
        const deleted = this.roles.delete(id)
        for (const [k, ur] of this.userRoles) {
            if (ur.roleId === id) this.userRoles.delete(k)
        }
        return deleted
    }
    async listUserRoleAssignments(userId: string) {
        return [...this.userRoles.values()].filter((ur) => ur.userId === userId)
    }
    async assignUserRole(userId: string, roleId: string, appId: string | null) {
        for (const ur of this.userRoles.values()) {
            if (ur.userId === userId && ur.roleId === roleId) return false
        }
        const rec: StoredUserRoleRecord = { id: generateHexId(), userId, roleId, appId, createdAt: new Date() }
        this.userRoles.set(rec.id, rec)
        return true
    }
    async removeUserRole(userId: string, roleId: string) {
        for (const [k, ur] of this.userRoles) {
            if (ur.userId === userId && ur.roleId === roleId) {
                this.userRoles.delete(k)
                return true
            }
        }
        return false
    }
}
