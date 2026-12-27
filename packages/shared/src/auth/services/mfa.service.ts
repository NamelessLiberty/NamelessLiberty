import {
    decryptAtRest,
    encryptAtRest,
    generateNumericOtp,
    safeEqual,
    sha256Hex,
    type EphemeralStore,
    type MfaMethod,
} from "../../auth-core/index.ts"
import type { AuthEmailSender, AuthStorageAdapter, StoredUserRecord } from "../adapter.ts"
import {
    buildOtpAuthUri,
    generateBackupCodes,
    generateTotpSecret,
    hashBackupCode,
    verifyPassword,
    verifyTotpCodeWithStep,
} from "../crypto.ts"

const EMAIL_MFA_TTL_SECONDS = 600
const EMAIL_MFA_COOLDOWN_SECONDS = 60
const TOTP_SETUP_TTL_SECONDS = 600
const TOTP_REPLAY_TTL_SECONDS = 90

export function createMfaService(options: {
    adapter: AuthStorageAdapter
    store: EphemeralStore
    encryptionKey: string
    emailSender: AuthEmailSender
    issuerName: string
}) {
    const { adapter, store, encryptionKey, emailSender, issuerName } = options

    async function getAvailableMethods(user: StoredUserRecord): Promise<MfaMethod[]> {
        const methods: MfaMethod[] = []
        if (user.totpEnabled && user.totpSecretEnc) methods.push("totp")
        if (user.emailMfaEnabled) methods.push("email")
        const passkeys = await adapter.listUserPasskeys(user.id)
        if (passkeys.length > 0) methods.push("passkey")
        if (user.backupCodeHashes.length > 0) methods.push("backup")
        return methods
    }

    async function getStatus(userId: string) {
        const user = await adapter.findUserById(userId)
        if (!user) return null
        const passkeys = await adapter.listUserPasskeys(userId)
        return {
            totpEnabled: user.totpEnabled,
            emailMfaEnabled: user.emailMfaEnabled,
            passkeyCount: passkeys.length,
            backupCodesRemaining: user.backupCodeHashes.length,
            methods: await getAvailableMethods(user),
        }
    }

    async function beginTotpSetup(userId: string) {
        const user = await adapter.findUserById(userId)
        if (!user) return null
        const secret = generateTotpSecret()
        const otpauthUri = buildOtpAuthUri({
            issuer: issuerName,
            accountName: user.email || user.username,
            secret,
        })
        await store.setString(`totp:setup:${userId}`, secret, TOTP_SETUP_TTL_SECONDS)
        return { secret, otpauthUri, expiresInSeconds: TOTP_SETUP_TTL_SECONDS }
    }

    async function enableTotp(userId: string, code: string) {
        const secret = await store.getString(`totp:setup:${userId}`)
        if (!secret) {
            return { ok: false as const, message: "No pending TOTP setup found or setup expired" }
        }
        const step = verifyTotpCodeWithStep(secret, code)
        if (step === null) {
            return { ok: false as const, message: "Invalid TOTP verification code" }
        }
        const enc = encryptAtRest(secret, encryptionKey)
        await adapter.updateUser(userId, { totpSecretEnc: enc, totpEnabled: true })
        await store.del(`totp:setup:${userId}`)
        await store.setIfNotExists(`totp:used:${userId}:${step}`, "1", TOTP_REPLAY_TTL_SECONDS)
        return { ok: true as const }
    }

    async function disableTotp(userId: string, password: string) {
        const user = await adapter.findUserById(userId)
        if (!user || !(await verifyPassword(password, user.passwordHash))) {
            return { ok: false as const, message: "Invalid password" }
        }
        await adapter.updateUser(userId, { totpSecretEnc: null, totpEnabled: false })
        return { ok: true as const }
    }

    async function verifyTotpForUser(user: StoredUserRecord, code: string): Promise<boolean> {
        if (!user.totpEnabled || !user.totpSecretEnc) return false
        let secret: string
        try {
            secret = decryptAtRest(user.totpSecretEnc, encryptionKey)
        } catch {
            return false
        }
        const step = verifyTotpCodeWithStep(secret, code)
        if (step === null) return false
        // Replay guard: each TOTP time-step can only be accepted once per user
        const fresh = await store.setIfNotExists(
            `totp:used:${user.id}:${step}`,
            "1",
            TOTP_REPLAY_TTL_SECONDS,
        )
        return fresh
    }

    async function sendEmailOtp(user: StoredUserRecord, purpose: "login" | "setup", keySuffix: string) {
        const cooldownKey = `mfa:email:cd:${user.id}:${purpose}`
        const allowed = await store.setIfNotExists(cooldownKey, "1", EMAIL_MFA_COOLDOWN_SECONDS)
        if (!allowed) {
            return { ok: false as const, message: "Please wait before requesting another code" }
        }
        const code = generateNumericOtp(6)
        await store.setString(
            `mfa:email:${purpose}:${keySuffix}`,
            sha256Hex(`${user.id}:${code}`),
            EMAIL_MFA_TTL_SECONDS,
        )
        await emailSender.sendMfaCode({
            to: user.email,
            code,
            expiresMinutes: Math.round(EMAIL_MFA_TTL_SECONDS / 60),
            username: user.username,
        })
        return { ok: true as const, expiresInSeconds: EMAIL_MFA_TTL_SECONDS }
    }

    async function verifyEmailOtp(userId: string, purpose: "login" | "setup", keySuffix: string, code: string): Promise<boolean> {
        const key = `mfa:email:${purpose}:${keySuffix}`
        const expectedHash = await store.getString(key)
        if (!expectedHash) return false
        const candidateHash = sha256Hex(`${userId}:${code.trim()}`)
        if (!safeEqual(candidateHash, expectedHash)) return false
        await store.del(key)
        return true
    }

    async function enableEmailMfa(userId: string, code: string) {
        const user = await adapter.findUserById(userId)
        if (!user) return { ok: false as const, message: "User not found" }
        const valid = await verifyEmailOtp(userId, "setup", userId, code)
        if (!valid) return { ok: false as const, message: "Invalid or expired verification code" }
        await adapter.updateUser(userId, { emailMfaEnabled: true, emailVerified: true })
        return { ok: true as const }
    }

    async function disableEmailMfa(userId: string, password: string) {
        const user = await adapter.findUserById(userId)
        if (!user || !(await verifyPassword(password, user.passwordHash))) {
            return { ok: false as const, message: "Invalid password" }
        }
        await adapter.updateUser(userId, { emailMfaEnabled: false })
        return { ok: true as const }
    }

    async function regenerateBackupCodes(userId: string, password: string) {
        const user = await adapter.findUserById(userId)
        if (!user || !(await verifyPassword(password, user.passwordHash))) {
            return { ok: false as const, message: "Invalid password" }
        }
        const { codes, hashes } = generateBackupCodes(10)
        await adapter.updateUser(userId, { backupCodeHashes: hashes })
        return { ok: true as const, codes }
    }

    async function consumeBackupCode(user: StoredUserRecord, code: string): Promise<boolean> {
        const candidateHash = hashBackupCode(code)
        const idx = user.backupCodeHashes.findIndex((h) => safeEqual(h, candidateHash))
        if (idx === -1) return false
        const remaining = user.backupCodeHashes.filter((_, i) => i !== idx)
        await adapter.updateUser(user.id, { backupCodeHashes: remaining })
        return true
    }

    return {
        getAvailableMethods,
        getStatus,
        beginTotpSetup,
        enableTotp,
        disableTotp,
        verifyTotpForUser,
        sendEmailOtp,
        verifyEmailOtp,
        enableEmailMfa,
        disableEmailMfa,
        regenerateBackupCodes,
        consumeBackupCode,
    }
}

export type MfaService = ReturnType<typeof createMfaService>
