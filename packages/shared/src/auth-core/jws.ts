import {
    createCipheriv,
    createDecipheriv,
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
    sign as nodeSign,
    verify as nodeVerify,
} from "node:crypto"
import type { KeyObject, webcrypto } from "node:crypto"
import type { JwkEntry, SigningAlgorithm, SigningKeyRecord, SigningKeyStatus } from "./types.ts"

const AES_ALG = "aes-256-gcm"
const AES_IV_BYTES = 12
const AES_TAG_BYTES = 16

function parseEncryptionKey(secret: string): Buffer {
    const trimmed = secret.trim()
    if (!trimmed) {
        throw new Error("ENCRYPTION_KEY is required")
    }
    if (trimmed.length === 64 && /^[0-9a-fA-F]+$/.test(trimmed)) {
        return Buffer.from(trimmed, "hex")
    }
    if (trimmed.length < 32) {
        throw new Error("ENCRYPTION_KEY must be a 64-character hex string or at least 32 characters")
    }
    return Buffer.from(
        hkdfSync("sha256", Buffer.from(trimmed, "utf8"), Buffer.from("namelessliberty-auth-v1"), Buffer.from("aes-256-gcm-master-key"), 32),
    )
}

export function encryptAtRest(plaintext: string, hexKey: string): string {
    const key = parseEncryptionKey(hexKey)
    const iv = randomBytes(AES_IV_BYTES)
    const cipher = createCipheriv(AES_ALG, key, iv)
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return `${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`
}

export function decryptAtRest(ciphertext: string, hexKey: string): string {
    const parts = ciphertext.split(".")
    if (parts.length !== 3) throw new Error("Invalid encrypted payload format")
    const [ivB64, tagB64, dataB64] = parts
    const key = parseEncryptionKey(hexKey)
    const iv = Buffer.from(ivB64!, "base64url")
    const tag = Buffer.from(tagB64!, "base64url")
    if (iv.length !== AES_IV_BYTES || tag.length !== AES_TAG_BYTES) {
        throw new Error("Invalid encrypted payload metadata")
    }
    const decipher = createDecipheriv(AES_ALG, key, iv)
    decipher.setAuthTag(tag)
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(dataB64!, "base64url")),
        decipher.final(),
    ])
    return decrypted.toString("utf8")
}

function base64UrlJson(obj: Record<string, unknown>): string {
    return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
}

function generateKeyPairForAlg(alg: SigningAlgorithm): {
    publicKey: KeyObject
    privateKey: KeyObject
} {
    if (alg === "ES256") {
        return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    }
    if (alg === "EdDSA") {
        return generateKeyPairSync("ed25519")
    }
    return generateKeyPairSync("rsa", { modulusLength: 2048 })
}

function computeKid(publicJwk: Record<string, unknown>, alg: SigningAlgorithm): string {
    const thumbprint = createHash("sha256")
        .update(JSON.stringify(publicJwk), "utf8")
        .digest("base64url")
        .slice(0, 16)
    return `${alg.toLowerCase()}-${thumbprint}`
}

export function signJws(
    payload: Record<string, unknown>,
    key: { kid: string; alg: SigningAlgorithm; privateKey: KeyObject },
    typ = "JWT",
): string {
    const header = { alg: key.alg, typ, kid: key.kid }
    const encodedHeader = base64UrlJson(header)
    const encodedPayload = base64UrlJson(payload)
    const signingInput = `${encodedHeader}.${encodedPayload}`
    const data = Buffer.from(signingInput, "utf8")

    let signature: Buffer
    if (key.alg === "ES256") {
        signature = nodeSign("sha256", data, { key: key.privateKey, dsaEncoding: "ieee-p1363" })
    } else if (key.alg === "EdDSA") {
        signature = nodeSign(null, data, key.privateKey)
    } else {
        signature = nodeSign("sha256", data, key.privateKey)
    }

    return `${signingInput}.${signature.toString("base64url")}`
}

export interface DecodedJwsHeader {
    alg?: string
    kid?: string
    typ?: string
}

export function decodeJwsParts(token: string): {
    header: DecodedJwsHeader
    payload: Record<string, unknown>
    signingInput: string
    signature: Buffer
} | null {
    const parts = token.split(".")
    if (parts.length !== 3) return null
    const [h, p, s] = parts
    if (!h || !p || !s) return null
    try {
        const header = JSON.parse(Buffer.from(h, "base64url").toString("utf8")) as DecodedJwsHeader
        const payload = JSON.parse(Buffer.from(p, "base64url").toString("utf8")) as Record<string, unknown>
        return {
            header,
            payload,
            signingInput: `${h}.${p}`,
            signature: Buffer.from(s, "base64url"),
        }
    } catch {
        return null
    }
}

export function verifyJwsSignature(
    signingInput: string,
    signature: Buffer,
    alg: string,
    publicKey: KeyObject,
): boolean {
    const data = Buffer.from(signingInput, "utf8")
    try {
        if (alg === "ES256") {
            return nodeVerify("sha256", data, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)
        }
        if (alg === "EdDSA") {
            return nodeVerify(null, data, publicKey, signature)
        }
        if (alg === "RS256") {
            return nodeVerify("sha256", data, publicKey, signature)
        }
        return false
    } catch {
        return false
    }
}

export function jwkToKeyObject(jwk: JwkEntry): KeyObject {
    return createPublicKey({ key: jwk as unknown as webcrypto.JsonWebKey, format: "jwk" })
}

export interface VerifiedJwtResult {
    header: DecodedJwsHeader
    payload: Record<string, unknown>
}

export function verifyJwtClaims(
    payload: Record<string, unknown>,
    options: { issuer?: string; audience?: string | readonly string[]; clockSkewSeconds?: number } = {},
): boolean {
    const now = Math.floor(Date.now() / 1000)
    const skew = options.clockSkewSeconds ?? 30

    if (typeof payload.exp !== "number" || payload.exp + skew <= now) return false
    if (typeof payload.nbf === "number" && payload.nbf - skew > now) return false
    if (options.issuer && payload.iss !== options.issuer) return false

    if (options.audience !== undefined) {
        const allowed = Array.isArray(options.audience) ? options.audience : [options.audience]
        const aud = payload.aud
        if (typeof aud === "string") {
            if (!allowed.includes(aud)) return false
        } else if (Array.isArray(aud)) {
            if (!aud.some((a) => typeof a === "string" && allowed.includes(a))) return false
        } else {
            return false
        }
    }

    return true
}

export interface SigningKeyStorage {
    listSigningKeys(): Promise<SigningKeyRecord[]>
    saveSigningKey(record: SigningKeyRecord): Promise<SigningKeyRecord>
    updateSigningKeyStatus(kid: string, status: SigningKeyStatus, rotatedAt?: Date | null): Promise<void>
}

export interface LoadedSigningKey {
    kid: string
    alg: SigningAlgorithm
    status: SigningKeyStatus
    publicJwk: JwkEntry
    publicKey: KeyObject
    privateKey: KeyObject
}

export class SigningKeyManager {
    private keys = new Map<string, LoadedSigningKey>()
    private loaded = false
    private loadingPromise: Promise<void> | null = null
    private readonly storage: SigningKeyStorage
    private readonly encryptionKey: string
    private readonly primaryAlg: SigningAlgorithm
    private readonly supportedAlgs: SigningAlgorithm[]

    constructor(options: {
        storage: SigningKeyStorage
        encryptionKey: string
        primaryAlg?: SigningAlgorithm
        supportedAlgs?: SigningAlgorithm[]
    }) {
        this.storage = options.storage
        this.encryptionKey = options.encryptionKey
        this.primaryAlg = options.primaryAlg ?? "ES256"
        this.supportedAlgs = options.supportedAlgs ?? ["ES256", "EdDSA"]
    }

    async ensureLoaded(): Promise<void> {
        if (this.loaded) return
        if (this.loadingPromise) return this.loadingPromise
        this.loadingPromise = this.loadAndProvision().finally(() => {
            this.loadingPromise = null
        })
        return this.loadingPromise
    }

    private async loadAndProvision(): Promise<void> {
        const existing = await this.storage.listSigningKeys()
        this.keys.clear()

        for (const rec of existing) {
            if (rec.status === "revoked") continue
            try {
                const privatePem = decryptAtRest(rec.privateKeyEnc, this.encryptionKey)
                const privateKey = createPrivateKey(privatePem)
                const publicKey = jwkToKeyObject(rec.publicJwk)
                this.keys.set(rec.kid, {
                    kid: rec.kid,
                    alg: rec.alg,
                    status: rec.status,
                    publicJwk: rec.publicJwk,
                    publicKey,
                    privateKey,
                })
            } catch {
                // Skip keys that fail decryption (e.g. rotated master key)
            }
        }

        for (const alg of this.supportedAlgs) {
            const hasActive = [...this.keys.values()].some((k) => k.alg === alg && k.status === "active")
            if (!hasActive) {
                await this.provisionKey(alg)
            }
        }

        this.loaded = true
    }

    private async provisionKey(alg: SigningAlgorithm): Promise<LoadedSigningKey> {
        const { publicKey, privateKey } = generateKeyPairForAlg(alg)
        const rawJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>
        const kid = computeKid(rawJwk, alg)
        const publicJwk: JwkEntry = {
            ...rawJwk,
            kty: String(rawJwk.kty ?? ""),
            kid,
            use: "sig",
            alg,
        }
        const privatePem = Buffer.from(
            privateKey.export({ format: "pem", type: "pkcs8" }),
        ).toString("utf8")
        const record: SigningKeyRecord = {
            id: randomBytes(16).toString("hex"),
            kid,
            alg,
            publicJwk,
            privateKeyEnc: encryptAtRest(privatePem, this.encryptionKey),
            status: "active",
            rotatedAt: null,
            createdAt: new Date(),
        }
        await this.storage.saveSigningKey(record)
        const loaded: LoadedSigningKey = {
            kid,
            alg,
            status: "active",
            publicJwk,
            publicKey,
            privateKey,
        }
        this.keys.set(kid, loaded)
        return loaded
    }

    async rotateKey(alg: SigningAlgorithm = this.primaryAlg): Promise<LoadedSigningKey> {
        await this.ensureLoaded()
        const now = new Date()
        for (const key of this.keys.values()) {
            if (key.alg === alg && key.status === "active") {
                key.status = "verify_only"
                await this.storage.updateSigningKeyStatus(key.kid, "verify_only", now)
            }
        }
        return this.provisionKey(alg)
    }

    async getActiveKey(alg: SigningAlgorithm = this.primaryAlg): Promise<LoadedSigningKey> {
        await this.ensureLoaded()
        for (const key of this.keys.values()) {
            if (key.alg === alg && key.status === "active") return key
        }
        return this.provisionKey(alg)
    }

    async getJwks(): Promise<{ keys: JwkEntry[] }> {
        await this.ensureLoaded()
        return {
            keys: [...this.keys.values()]
                .filter((k) => k.status !== "revoked")
                .map((k) => k.publicJwk),
        }
    }

    async signToken(
        payload: Record<string, unknown>,
        options: { alg?: SigningAlgorithm; typ?: string } = {},
    ): Promise<string> {
        const key = await this.getActiveKey(options.alg ?? this.primaryAlg)
        return signJws(payload, key, options.typ ?? "JWT")
    }

    async verifyToken(
        rawJwt: string,
        options: { issuer?: string; audience?: string | readonly string[]; clockSkewSeconds?: number } = {},
    ): Promise<VerifiedJwtResult | null> {
        await this.ensureLoaded()
        const decoded = decodeJwsParts(rawJwt)
        if (!decoded || !decoded.header.kid || !decoded.header.alg) return null

        let entry = this.keys.get(decoded.header.kid)
        if (!entry) {
            this.loaded = false
            await this.ensureLoaded()
            entry = this.keys.get(decoded.header.kid)
        }
        if (!entry || entry.status === "revoked" || entry.alg !== decoded.header.alg) return null

        const sigOk = verifyJwsSignature(decoded.signingInput, decoded.signature, entry.alg, entry.publicKey)
        if (!sigOk) return null
        if (!verifyJwtClaims(decoded.payload, options)) return null

        return { header: decoded.header, payload: decoded.payload }
    }
}

export class JwksVerifier {
    private cache = new Map<string, { alg?: string; publicKey: KeyObject }>()
    private expiresAt = 0
    private lastRefreshAt = 0
    private refreshing: Promise<void> | null = null
    private readonly fetchJwks: () => Promise<{ keys: JwkEntry[] }>
    private readonly cacheTtlMs: number
    private readonly minRefreshIntervalMs: number

    constructor(options: {
        fetchJwks: () => Promise<{ keys: JwkEntry[] }>
        cacheTtlMs?: number
        minRefreshIntervalMs?: number
    }) {
        this.fetchJwks = options.fetchJwks
        this.cacheTtlMs = options.cacheTtlMs ?? 5 * 60_000
        this.minRefreshIntervalMs = options.minRefreshIntervalMs ?? 5_000
    }

    private async refresh(force = false): Promise<void> {
        const now = Date.now()
        if (!force && this.expiresAt > now && this.cache.size > 0) return
        if (force && now - this.lastRefreshAt < this.minRefreshIntervalMs && this.cache.size > 0) return
        if (this.refreshing) return this.refreshing

        this.refreshing = (async () => {
            try {
                const jwks = await this.fetchJwks()
                const next = new Map<string, { alg?: string; publicKey: KeyObject }>()
                for (const jwk of jwks.keys ?? []) {
                    if (!jwk.kid) continue
                    try {
                        next.set(jwk.kid, {
                            alg: jwk.alg,
                            publicKey: jwkToKeyObject(jwk),
                        })
                    } catch {
                        // Ignore unsupported key algorithms
                    }
                }
                if (next.size > 0) {
                    this.cache = next
                    this.expiresAt = Date.now() + this.cacheTtlMs
                    this.lastRefreshAt = Date.now()
                }
            } finally {
                this.refreshing = null
            }
        })()

        return this.refreshing
    }

    async verify(
        rawJwt: string,
        options: { issuer?: string; audience?: string | readonly string[]; clockSkewSeconds?: number } = {},
    ): Promise<VerifiedJwtResult | null> {
        const decoded = decodeJwsParts(rawJwt)
        if (!decoded || !decoded.header.kid || !decoded.header.alg) return null

        await this.refresh(false)
        let entry = this.cache.get(decoded.header.kid)
        if (!entry) {
            await this.refresh(true)
            entry = this.cache.get(decoded.header.kid)
        }
        if (!entry) return null
        if (entry.alg && entry.alg !== decoded.header.alg) return null

        const sigOk = verifyJwsSignature(decoded.signingInput, decoded.signature, decoded.header.alg, entry.publicKey)
        if (!sigOk) return null
        if (!verifyJwtClaims(decoded.payload, options)) return null

        return { header: decoded.header, payload: decoded.payload }
    }
}
