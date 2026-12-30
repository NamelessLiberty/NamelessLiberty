import { createHash, randomBytes, randomInt, timingSafeEqual as nodeTimingSafeEqual } from "node:crypto"
import type { TokenPrefixConfig } from "./types.ts"

export const DEFAULT_NAMESPACE = "eleuthia"
export const DEFAULT_TOKEN_RANDOM_BYTES = 32
export const API_KEY_PUBLIC_ID_BYTES = 6
export const API_KEY_SECRET_BYTES = 32

export function createTokenConfig(
    input: Partial<TokenPrefixConfig> & { namespace?: string } = {},
): TokenPrefixConfig {
    const namespace = (input.namespace?.trim() || DEFAULT_NAMESPACE).toLowerCase()
    return {
        namespace,
        accessPrefix: input.accessPrefix ?? `${namespace}_tk-`,
        refreshPrefix: input.refreshPrefix ?? `${namespace}_rft-`,
        apiKeyPrefix: input.apiKeyPrefix ?? `${namespace}_k-`,
        accessCookieName: input.accessCookieName ?? `${namespace}_access`,
        refreshCookieName: input.refreshCookieName ?? `${namespace}_refresh`,
    }
}

export function sha256Hex(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("hex")
}

export function sha256Base64Url(value: string): string {
    return createHash("sha256").update(value, "utf8").digest("base64url")
}

export function generateHexId(byteLength = 16): string {
    return randomBytes(byteLength).toString("hex")
}

export function generateRandomToken(byteLength = DEFAULT_TOKEN_RANDOM_BYTES): string {
    return randomBytes(byteLength).toString("base64url")
}

export function generatePrefixedToken(prefix: string, byteLength = DEFAULT_TOKEN_RANDOM_BYTES): string {
    return `${prefix}${generateRandomToken(byteLength)}`
}

export function formatAccessToken(jwt: string, config: TokenPrefixConfig): string {
    return jwt.startsWith(config.accessPrefix) ? jwt : `${config.accessPrefix}${jwt}`
}

export function stripAccessTokenPrefix(token: string, config: TokenPrefixConfig): { rawJwt: string; prefixed: boolean } {
    if (token.startsWith(config.accessPrefix)) {
        return { rawJwt: token.slice(config.accessPrefix.length), prefixed: true }
    }
    return { rawJwt: token, prefixed: false }
}

export function generateRefreshToken(config: TokenPrefixConfig): string {
    return `${config.refreshPrefix}${generateRandomToken(DEFAULT_TOKEN_RANDOM_BYTES)}`
}

export async function hashSecret(value: string): Promise<string> {
    return Bun.password.hash(value, { algorithm: "argon2id" })
}

export async function verifySecret(value: string, hash: string): Promise<boolean> {
    return Bun.password.verify(value, hash)
}

export async function generateApiKey(config: TokenPrefixConfig): Promise<{
    fullKey: string
    publicId: string
    secret: string
    secretHash: string
}> {
    const publicId = randomBytes(API_KEY_PUBLIC_ID_BYTES).toString("hex")
    const secret = randomBytes(API_KEY_SECRET_BYTES).toString("base64url")
    return {
        fullKey: `${config.apiKeyPrefix}${publicId}.${secret}`,
        publicId,
        secret,
        secretHash: await hashSecret(secret),
    }
}

export function parseApiKey(
    token: string,
    config: TokenPrefixConfig,
): { publicId: string; secret: string } | null {
    if (!token.startsWith(config.apiKeyPrefix)) return null
    const rest = token.slice(config.apiKeyPrefix.length)
    const dotIdx = rest.indexOf(".")
    if (dotIdx <= 0 || dotIdx === rest.length - 1) return null
    const publicId = rest.slice(0, dotIdx)
    const secret = rest.slice(dotIdx + 1)
    if (!/^[a-f0-9]+$/i.test(publicId) || secret.length < 16) return null
    return { publicId, secret }
}

export function safeEqual(a: string, b: string): boolean {
    const hashA = createHash("sha256").update(a, "utf8").digest()
    const hashB = createHash("sha256").update(b, "utf8").digest()
    return nodeTimingSafeEqual(hashA, hashB)
}

const UNAMBIGUOUS_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

/**
 * Generates an 8-character unambiguous user pairing code formatted as `XXXX-XXXX`.
 */
export function generatePairingCode(): string {
    let out = ""
    for (let i = 0; i < 8; i++) {
        out += UNAMBIGUOUS_ALPHABET[randomInt(0, UNAMBIGUOUS_ALPHABET.length)]
        if (i === 3) out += "-"
    }
    return out
}

export function normalizePairingCode(code: string): string {
    return code.replace(/[\s-]+/g, "").toUpperCase()
}

export function generateNumericOtp(digits = 6): string {
    const max = 10 ** digits
    return String(randomInt(0, max)).padStart(digits, "0")
}

export function extractBearerOrApiKey(
    headers: Headers,
    cookieToken?: string,
): string | null {
    const authHeader = headers.get("authorization")
    if (authHeader) {
        const lower = authHeader.toLowerCase()
        if (lower.startsWith("bearer ")) {
            const val = authHeader.slice(7).trim()
            if (val) return val
        }
    }
    const apiKeyHeader = headers.get("x-api-key") ?? headers.get("apikey")
    if (apiKeyHeader?.trim()) return apiKeyHeader.trim()
    if (cookieToken?.trim()) return cookieToken.trim()
    return null
}

export function isLikelyJwt(token: string): boolean {
    const parts = token.split(".")
    return parts.length === 3 && parts[0]!.length > 0 && parts[1]!.length > 0 && parts[2]!.length > 0
}

export function computeAccessTokenHashClaim(accessToken: string, alg: string): string {
    const hashAlg = alg === "RS384" || alg === "ES384" ? "sha384" : alg === "RS512" || alg === "ES512" || alg === "EdDSA" ? "sha512" : "sha256"
    const digest = createHash(hashAlg).update(accessToken, "ascii").digest()
    return digest.subarray(0, digest.length / 2).toString("base64url")
}
