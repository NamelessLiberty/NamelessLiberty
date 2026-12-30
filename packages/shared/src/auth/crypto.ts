import { createHmac, randomBytes } from "node:crypto"
import { safeEqual, sha256Hex } from "../auth-core/index.ts"

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
const TOTP_PERIOD_SECONDS = 30
const TOTP_WINDOW = 1
const TOTP_DIGITS = 6
const TOTP_MODULUS = 1_000_000

export async function hashPassword(password: string): Promise<string> {
    return Bun.password.hash(password, { algorithm: "argon2id" })
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
    return Bun.password.verify(password, hash)
}

export function validatePasswordStrength(password: string, minLength = 12, maxLength = 256): string | null {
    if (password.length < minLength) {
        return `Password must be at least ${minLength} characters long`
    }
    if (password.length > maxLength) {
        return `Password must be at most ${maxLength} characters long`
    }
    const digitCount = (password.match(/\d/g) ?? []).length
    if (digitCount < 2) {
        return "Password must contain at least 2 numbers"
    }
    if (!/[A-Z]/.test(password)) {
        return "Password must contain at least 1 uppercase letter"
    }
    if (!/[a-z]/.test(password)) {
        return "Password must contain at least 1 lowercase letter"
    }
    if (!/[^A-Za-z0-9]/.test(password)) {
        return "Password must contain at least 1 special character"
    }
    return null
}

export function base32Encode(data: Uint8Array): string {
    let bits = 0
    let value = 0
    let output = ""
    for (const byte of data) {
        value = (value << 8) | byte
        bits += 8
        while (bits >= 5) {
            output += BASE32_ALPHABET[(value >>> (bits - 5)) & 0x1f]
            bits -= 5
        }
    }
    if (bits > 0) {
        output += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]
    }
    return output
}

export function base32Decode(input: string): Uint8Array {
    const compact = input.toUpperCase().replace(/\s+/g, "")
    let end = compact.length
    while (end > 0 && compact.charCodeAt(end - 1) === 61) end--
    const cleaned = end === compact.length ? compact : compact.slice(0, end)
    let bits = 0
    let value = 0
    const bytes: number[] = []
    for (const char of cleaned) {
        const idx = BASE32_ALPHABET.indexOf(char)
        if (idx === -1) throw new Error("Invalid base32 character")
        value = (value << 5) | idx
        bits += 5
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 0xff)
            bits -= 8
        }
    }
    return new Uint8Array(bytes)
}

export function generateTotpSecret(): string {
    return base32Encode(randomBytes(20))
}

export function buildOtpAuthUri(params: {
    issuer: string
    accountName: string
    secret: string
}): string {
    const label = encodeURIComponent(`${params.issuer}:${params.accountName}`)
    return `otpauth://totp/${label}?secret=${encodeURIComponent(params.secret)}&issuer=${encodeURIComponent(params.issuer)}&digits=${TOTP_DIGITS}&period=${TOTP_PERIOD_SECONDS}`
}

export function computeTotpCodeForStep(secret: string, step: number): string {
    const secretBytes = base32Decode(secret)
    const counterBuf = Buffer.alloc(8)
    counterBuf.writeBigUInt64BE(BigInt(step), 0)
    const digest = createHmac("sha1", secretBytes).update(counterBuf).digest()
    const offset = digest[digest.length - 1]! & 0x0f
    const code =
        ((digest[offset]! & 0x7f) << 24) |
        ((digest[offset + 1]! & 0xff) << 16) |
        ((digest[offset + 2]! & 0xff) << 8) |
        (digest[offset + 3]! & 0xff)
    return String(code % TOTP_MODULUS).padStart(TOTP_DIGITS, "0")
}

/**
 * Verifies a 6-digit TOTP code and returns the matched time-step index
 * (or `null` if invalid) so callers can record the step in Redis to prevent replay.
 */
export function verifyTotpCodeWithStep(
    secret: string,
    code: string,
    nowMs = Date.now(),
): number | null {
    const cleaned = code.trim()
    if (!/^\d{6}$/.test(cleaned)) return null
    const currentStep = Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS)
    for (let delta = -TOTP_WINDOW; delta <= TOTP_WINDOW; delta++) {
        const step = currentStep + delta
        const expected = computeTotpCodeForStep(secret, step)
        if (safeEqual(cleaned, expected)) return step
    }
    return null
}

export function generateBackupCodes(count = 10): {
    codes: string[]
    hashes: string[]
} {
    const codes: string[] = []
    const hashes: string[] = []
    for (let i = 0; i < count; i++) {
        const raw = randomBytes(5).toString("hex").toUpperCase()
        const formatted = `${raw.slice(0, 5)}-${raw.slice(5, 10)}`
        codes.push(formatted)
        hashes.push(hashBackupCode(formatted))
    }
    return { codes, hashes }
}

export function hashBackupCode(code: string): string {
    return sha256Hex(code.replace(/[\s-]+/g, "").toUpperCase())
}
