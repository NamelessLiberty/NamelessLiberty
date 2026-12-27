import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
    type AuthenticationResponseJSON,
    type AuthenticatorTransportFuture,
    type RegistrationResponseJSON,
} from "@simplewebauthn/server"
import { generateHexId, type EphemeralStore } from "../../auth-core/index.ts"
import type { AuthStorageAdapter, StoredPasskeyRecord, StoredUserRecord } from "../adapter.ts"
import { verifyPassword } from "../crypto.ts"

const WEBAUTHN_CHALLENGE_TTL_SECONDS = 300

interface StoredChallenge {
    challenge: string
    purpose: "register" | "login" | "mfa"
    userId: string | null
    ticketId: string | null
    rpId: string
}

export interface PasskeyDto {
    id: string
    credentialId: string
    name: string
    deviceType: string | null
    backedUp: boolean
    transports: string[]
    lastUsedAt: string | null
    createdAt: string
}

function serializePasskey(p: StoredPasskeyRecord): PasskeyDto {
    return {
        id: p.id,
        credentialId: p.credentialId,
        name: p.name,
        deviceType: p.deviceType,
        backedUp: p.backedUp,
        transports: [...p.transports],
        lastUsedAt: p.lastUsedAt ? p.lastUsedAt.toISOString() : null,
        createdAt: p.createdAt.toISOString(),
    }
}

function normalizeRpId(baseDomain: string): string {
    const clean = baseDomain.trim().toLowerCase().replace(/^\.+/, "").split(":")[0] ?? "localhost"
    if (clean === "127.0.0.1" || clean === "[::1]") return "localhost"
    return clean || "localhost"
}

export function createPasskeysService(options: {
    adapter: AuthStorageAdapter
    store: EphemeralStore
    baseDomain: string
    rpName: string
    allowedOrigins?: readonly string[]
}) {
    const { adapter, store, rpName } = options
    const defaultRpId = normalizeRpId(options.baseDomain)

    function isExpectedOrigin(origin: string): boolean {
        if (options.allowedOrigins?.includes(origin)) return true
        try {
            const url = new URL(origin)
            const host = url.hostname.toLowerCase()
            if (host === "localhost" || host === "127.0.0.1" || host === "[::1]") return true
            if (defaultRpId !== "localhost" && (host === defaultRpId || host.endsWith(`.${defaultRpId}`))) {
                return url.protocol === "https:"
            }
            return false
        } catch {
            return false
        }
    }

    async function listPasskeys(userId: string): Promise<PasskeyDto[]> {
        const rows = await adapter.listUserPasskeys(userId)
        return rows.map(serializePasskey)
    }

    async function createRegisterOptions(user: StoredUserRecord) {
        const existing = await adapter.listUserPasskeys(user.id)
        const challengeId = generateHexId()
        const regOptions = await generateRegistrationOptions({
            rpName,
            rpID: defaultRpId,
            userName: user.email || user.username,
            userDisplayName: user.displayName || user.username,
            userID: new TextEncoder().encode(user.id),
            attestationType: "none",
            excludeCredentials: existing.map((p) => ({
                id: p.credentialId,
                transports: p.transports as AuthenticatorTransportFuture[],
            })),
            authenticatorSelection: {
                residentKey: "preferred",
                userVerification: "required",
            },
        })

        await store.setJson(
            `webauthn:${challengeId}`,
            {
                challenge: regOptions.challenge,
                purpose: "register",
                userId: user.id,
                ticketId: null,
                rpId: defaultRpId,
            } satisfies StoredChallenge,
            WEBAUTHN_CHALLENGE_TTL_SECONDS,
        )

        return { challengeId, options: regOptions }
    }

    async function verifyRegister(
        userId: string,
        input: { challengeId: string; name: string; response: RegistrationResponseJSON },
    ): Promise<{ ok: true; passkey: PasskeyDto } | { ok: false; message: string }> {
        const state = await store.getDelJson<StoredChallenge>(`webauthn:${input.challengeId}`)
        if (!state || state.purpose !== "register" || state.userId !== userId) {
            return { ok: false, message: "Invalid or expired registration challenge" }
        }

        const originFromClient = (() => {
            try {
                const parsed = JSON.parse(
                    Buffer.from(input.response.response.clientDataJSON, "base64url").toString("utf8"),
                ) as { origin?: string }
                return parsed.origin ?? ""
            } catch {
                return ""
            }
        })()

        if (!isExpectedOrigin(originFromClient)) {
            return { ok: false, message: "Untrusted WebAuthn origin" }
        }

        try {
            const verification = await verifyRegistrationResponse({
                response: input.response,
                expectedChallenge: state.challenge,
                expectedOrigin: originFromClient,
                expectedRPID: state.rpId,
                requireUserVerification: true,
            })

            if (!verification.verified || !verification.registrationInfo) {
                return { ok: false, message: "Passkey verification failed" }
            }

            const { credential, credentialDeviceType, credentialBackedUp, aaguid } =
                verification.registrationInfo

            const created = await adapter.createPasskey({
                id: generateHexId(),
                userId,
                credentialId: credential.id,
                publicKey: Buffer.from(credential.publicKey).toString("base64url"),
                counter: credential.counter,
                transports: credential.transports ?? [],
                deviceType: credentialDeviceType,
                backedUp: credentialBackedUp,
                aaguid: aaguid || null,
                name: input.name.trim() || "Passkey",
                lastUsedAt: null,
            })

            return { ok: true, passkey: serializePasskey(created) }
        } catch (err) {
            return {
                ok: false,
                message: err instanceof Error ? err.message : "Passkey registration failed",
            }
        }
    }

    async function createAuthOptions(params: {
        purpose: "login" | "mfa"
        userId?: string | null
        ticketId?: string | null
        identifier?: string
    }) {
        const challengeId = generateHexId()
        let resolvedUserId = params.userId ?? null
        let allowCredentials: Array<{ id: string; transports?: AuthenticatorTransportFuture[] }> = []

        if (!resolvedUserId && params.identifier) {
            const clean = params.identifier.trim()
            const user =
                (await adapter.findUserByUsername(clean)) ?? (await adapter.findUserByEmail(clean))
            if (user) resolvedUserId = user.id
        }

        if (resolvedUserId) {
            const passkeys = await adapter.listUserPasskeys(resolvedUserId)
            allowCredentials = passkeys.map((p) => ({
                id: p.credentialId,
                transports: p.transports as AuthenticatorTransportFuture[],
            }))
        }

        const authOptions = await generateAuthenticationOptions({
            rpID: defaultRpId,
            userVerification: "required",
            ...(allowCredentials.length > 0 ? { allowCredentials } : {}),
        })

        await store.setJson(
            `webauthn:${challengeId}`,
            {
                challenge: authOptions.challenge,
                purpose: params.purpose,
                userId: resolvedUserId,
                ticketId: params.ticketId ?? null,
                rpId: defaultRpId,
            } satisfies StoredChallenge,
            WEBAUTHN_CHALLENGE_TTL_SECONDS,
        )

        return { challengeId, options: authOptions }
    }

    async function verifyAuthAssertion(input: {
        challengeId: string
        purpose: "login" | "mfa"
        expectedUserId?: string | null
        expectedTicketId?: string | null
        response: AuthenticationResponseJSON
    }): Promise<
        | { ok: true; user: StoredUserRecord; passkey: StoredPasskeyRecord }
        | { ok: false; message: string }
    > {
        const state = await store.getDelJson<StoredChallenge>(`webauthn:${input.challengeId}`)
        if (!state || state.purpose !== input.purpose) {
            return { ok: false, message: "Invalid or expired passkey challenge" }
        }
        if (input.expectedTicketId && state.ticketId !== input.expectedTicketId) {
            return { ok: false, message: "Passkey challenge does not match MFA ticket" }
        }
        if (input.expectedUserId && state.userId && state.userId !== input.expectedUserId) {
            return { ok: false, message: "Passkey challenge user mismatch" }
        }

        const passkey = await adapter.findPasskeyByCredentialId(input.response.id)
        if (!passkey) return { ok: false, message: "Unknown passkey credential" }
        if (input.expectedUserId && passkey.userId !== input.expectedUserId) {
            return { ok: false, message: "Passkey does not belong to this account" }
        }
        if (state.userId && passkey.userId !== state.userId) {
            return { ok: false, message: "Passkey does not match requested account" }
        }

        const user = await adapter.findUserById(passkey.userId)
        if (!user || user.disabled) return { ok: false, message: "Account not found or disabled" }

        const originFromClient = (() => {
            try {
                const parsed = JSON.parse(
                    Buffer.from(input.response.response.clientDataJSON, "base64url").toString("utf8"),
                ) as { origin?: string }
                return parsed.origin ?? ""
            } catch {
                return ""
            }
        })()

        if (!isExpectedOrigin(originFromClient)) {
            return { ok: false, message: "Untrusted WebAuthn origin" }
        }

        try {
            const verification = await verifyAuthenticationResponse({
                response: input.response,
                expectedChallenge: state.challenge,
                expectedOrigin: originFromClient,
                expectedRPID: state.rpId,
                requireUserVerification: true,
                credential: {
                    id: passkey.credentialId,
                    publicKey: new Uint8Array(Buffer.from(passkey.publicKey, "base64url")),
                    counter: passkey.counter,
                    transports: passkey.transports as AuthenticatorTransportFuture[],
                },
            })

            if (!verification.verified) {
                return { ok: false, message: "Invalid passkey signature" }
            }

            const newCounter = verification.authenticationInfo.newCounter
            await adapter.updatePasskey(passkey.id, {
                counter: Math.max(passkey.counter, newCounter),
                lastUsedAt: new Date(),
            })

            return { ok: true, user, passkey }
        } catch (err) {
            return {
                ok: false,
                message: err instanceof Error ? err.message : "Passkey authentication failed",
            }
        }
    }

    async function renamePasskey(userId: string, passkeyId: string, name: string): Promise<PasskeyDto | null> {
        const existing = await adapter.findPasskeyById(passkeyId)
        if (!existing || existing.userId !== userId) return null
        const updated = await adapter.updatePasskey(passkeyId, { name: name.trim() || "Passkey" })
        return updated ? serializePasskey(updated) : null
    }

    async function deletePasskey(userId: string, passkeyId: string, password: string) {
        const user = await adapter.findUserById(userId)
        if (!user || !(await verifyPassword(password, user.passwordHash))) {
            return "bad_password" as const
        }
        const existing = await adapter.findPasskeyById(passkeyId)
        if (!existing || existing.userId !== userId) {
            return "not_found" as const
        }
        await adapter.deletePasskey(passkeyId)
        return "ok" as const
    }

    return {
        rpId: defaultRpId,
        listPasskeys,
        createRegisterOptions,
        verifyRegister,
        createAuthOptions,
        verifyAuthAssertion,
        renamePasskey,
        deletePasskey,
    }
}

export type PasskeysService = ReturnType<typeof createPasskeysService>
