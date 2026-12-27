import { createHmac, randomBytes, timingSafeEqual } from "node:crypto"
import type { PeerAuthMode, VerifiedPeerContext } from "./types.ts"

export const HEADER_TARGET_APP = "x-target-app"
export const HEADER_SOURCE_APP = "x-nl-source-app"
export const HEADER_SOURCE_INSTANCE = "x-nl-source-instance"
export const HEADER_MODE = "x-nl-mode"
export const HEADER_TIMESTAMP = "x-nl-timestamp"
export const HEADER_NONCE = "x-nl-nonce"
export const HEADER_HOP = "x-nl-hop"
export const HEADER_CLIENT_IP = "x-nl-client-ip"
export const HEADER_SIGNATURE = "x-nl-signature"
export const INTERNAL_HEADER_PREFIX = "x-nl-"

const MAX_CLOCK_SKEW_MS = 60_000
const NONCE_TTL_MS = 120_000
const MAX_NONCE_CACHE_SIZE = 50_000

const verifiedRequestCache = new WeakMap<Request, VerifiedPeerContext | null>()

class NonceReplayCache {
    private readonly seen = new Map<string, number>()
    private lastSweep = 0

    hasAndRecord(nonce: string, now: number): boolean {
        if (now - this.lastSweep > 15_000 || this.seen.size >= MAX_NONCE_CACHE_SIZE) {
            this.sweep(now)
        }
        const existing = this.seen.get(nonce)
        if (existing !== undefined && existing > now) {
            return true
        }
        if (this.seen.size >= MAX_NONCE_CACHE_SIZE) {
            const oldest = this.seen.keys().next()
            if (!oldest.done) this.seen.delete(oldest.value)
        }
        this.seen.set(nonce, now + NONCE_TTL_MS)
        return false
    }

    private sweep(now: number): void {
        this.lastSweep = now
        for (const [key, exp] of this.seen) {
            if (exp <= now) this.seen.delete(key)
        }
    }
}

const nonceCache = new NonceReplayCache()

export interface SignPeerParams {
    secret: string
    method: string
    pathAndQuery: string
    sourceApp: string
    sourceInstance: string
    mode: PeerAuthMode
    hop: number
    clientIp?: string
    timestamp?: number
    nonce?: string
}

function buildCanonicalString(params: {
    method: string
    pathAndQuery: string
    sourceApp: string
    sourceInstance: string
    mode: PeerAuthMode
    hop: number
    clientIp: string
    timestamp: string
    nonce: string
}): string {
    return [
        "nl-v1",
        params.method.toUpperCase(),
        params.pathAndQuery,
        params.sourceApp,
        params.sourceInstance,
        params.mode,
        String(params.hop),
        params.clientIp,
        params.timestamp,
        params.nonce,
    ].join("\n")
}

function computeHmacHex(secret: string, data: string): string {
    return createHmac("sha256", secret).update(data, "utf8").digest("hex")
}

function safeEqualHex(a: string, b: string): boolean {
    if (a.length !== b.length || a.length === 0) return false
    const bufA = Buffer.from(a, "utf8")
    const bufB = Buffer.from(b, "utf8")
    if (bufA.length !== bufB.length) return false
    return timingSafeEqual(bufA, bufB)
}

export function buildSignedPeerHeaders(params: SignPeerParams): Record<string, string> {
    const timestamp = String(params.timestamp ?? Date.now())
    const nonce = params.nonce ?? randomBytes(16).toString("hex")
    const clientIp = params.clientIp ?? ""
    const canonical = buildCanonicalString({
        method: params.method,
        pathAndQuery: params.pathAndQuery,
        sourceApp: params.sourceApp,
        sourceInstance: params.sourceInstance,
        mode: params.mode,
        hop: params.hop,
        clientIp,
        timestamp,
        nonce,
    })
    const signature = computeHmacHex(params.secret, canonical)

    const out: Record<string, string> = {
        [HEADER_SOURCE_APP]: params.sourceApp,
        [HEADER_SOURCE_INSTANCE]: params.sourceInstance,
        [HEADER_MODE]: params.mode,
        [HEADER_TIMESTAMP]: timestamp,
        [HEADER_NONCE]: nonce,
        [HEADER_HOP]: String(params.hop),
        [HEADER_SIGNATURE]: signature,
    }
    if (clientIp) {
        out[HEADER_CLIENT_IP] = clientIp
    }
    return out
}

export function applySignedPeerHeaders(headers: Headers, params: SignPeerParams): void {
    const signed = buildSignedPeerHeaders(params)
    for (const [k, v] of Object.entries(signed)) {
        headers.set(k, v)
    }
}

export function stripInternalHeaders(headers: Headers): void {
    const toDelete: string[] = []
    headers.forEach((_value, key) => {
        const lower = key.toLowerCase()
        if (lower === HEADER_TARGET_APP || lower.startsWith(INTERNAL_HEADER_PREFIX)) {
            toDelete.push(key)
        }
    })
    for (const key of toDelete) {
        headers.delete(key)
    }
}

/**
 * Verifies HMAC-SHA256 inter-app headers on an incoming `Request`.
 * Results are cached per `Request` object so hooks (`onRequest`, CSRF, rate-limit)
 * verify and check replay protection exactly once.
 */
export function verifyPeerRequest(
    request: Request,
    secret: string,
): VerifiedPeerContext | null {
    const cached = verifiedRequestCache.get(request)
    if (cached !== undefined) return cached

    const result = verifyPeerRequestUncached(request, secret)
    verifiedRequestCache.set(request, result)
    return result
}

function verifyPeerRequestUncached(
    request: Request,
    secret: string,
): VerifiedPeerContext | null {
    if (!secret) return null

    const headers = request.headers
    const signature = headers.get(HEADER_SIGNATURE)
    if (!signature) return null

    const sourceApp = headers.get(HEADER_SOURCE_APP)
    const sourceInstance = headers.get(HEADER_SOURCE_INSTANCE)
    const mode = headers.get(HEADER_MODE)
    const timestampStr = headers.get(HEADER_TIMESTAMP)
    const nonce = headers.get(HEADER_NONCE)
    const hopStr = headers.get(HEADER_HOP)
    const clientIp = headers.get(HEADER_CLIENT_IP) ?? ""

    if (
        !sourceApp ||
        !sourceInstance ||
        (mode !== "direct" && mode !== "proxy") ||
        !timestampStr ||
        !nonce ||
        !hopStr
    ) {
        return null
    }

    const timestamp = Number(timestampStr)
    if (!Number.isFinite(timestamp)) return null

    const now = Date.now()
    if (Math.abs(now - timestamp) > MAX_CLOCK_SKEW_MS) return null

    const hop = Number(hopStr)
    if (!Number.isInteger(hop) || hop < 0) return null

    let pathAndQuery: string
    try {
        const parsed = new URL(request.url)
        pathAndQuery = `${parsed.pathname}${parsed.search}`
    } catch {
        return null
    }

    const canonical = buildCanonicalString({
        method: request.method,
        pathAndQuery,
        sourceApp,
        sourceInstance,
        mode,
        hop,
        clientIp,
        timestamp: timestampStr,
        nonce,
    })

    const expected = computeHmacHex(secret, canonical)
    if (!safeEqualHex(signature, expected)) return null

    if (nonceCache.hasAndRecord(nonce, now)) return null

    return {
        sourceApp,
        sourceInstance,
        mode,
        hop,
        ...(clientIp ? { clientIp } : {}),
    }
}

export function signUdpPacket(secret: string, bodyJson: string): string {
    const ts = String(Date.now())
    const sig = computeHmacHex(secret, `nl-udp-v1\n${ts}\n${bodyJson}`)
    return JSON.stringify({ ts, sig, payload: bodyJson })
}

export function verifyUdpPacket(secret: string, raw: string): string | null {
    try {
        const envelope = JSON.parse(raw) as { ts?: unknown; sig?: unknown; payload?: unknown }
        if (
            typeof envelope.ts !== "string" ||
            typeof envelope.sig !== "string" ||
            typeof envelope.payload !== "string"
        ) {
            return null
        }
        const tsNum = Number(envelope.ts)
        if (!Number.isFinite(tsNum) || Math.abs(Date.now() - tsNum) > MAX_CLOCK_SKEW_MS) {
            return null
        }
        const expected = computeHmacHex(secret, `nl-udp-v1\n${envelope.ts}\n${envelope.payload}`)
        if (!safeEqualHex(envelope.sig, expected)) return null
        return envelope.payload
    } catch {
        return null
    }
}
