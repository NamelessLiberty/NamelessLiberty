import { networkInterfaces } from "node:os"

export function normalizeAppId(raw: string): string {
    return raw.trim().toLowerCase()
}

export function isValidAppId(raw: string): boolean {
    return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw)
}

export function validatePeerBaseUrl(raw: string): URL | null {
    try {
        const parsed = new URL(raw)
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
        if (parsed.username || parsed.password) return null
        return parsed
    } catch {
        return null
    }
}

export function normalizeBaseUrl(raw: string): string | null {
    const parsed = validatePeerBaseUrl(raw)
    if (!parsed) return null
    return parsed.origin + (parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, ""))
}

export function resolveInternalPodUrl(options: { explicitUrl?: string; port: number }): string {
    if (options.explicitUrl) {
        const normalized = normalizeBaseUrl(options.explicitUrl)
        if (normalized) return normalized
    }

    const interfaces = networkInterfaces()
    for (const entries of Object.values(interfaces)) {
        if (!entries) continue
        for (const info of entries) {
            if (info.internal) continue
            if (info.family === "IPv4" && info.address) {
                return `http://${info.address}:${options.port}`
            }
        }
    }

    return `http://127.0.0.1:${options.port}`
}

export function isSafeProxyPath(path: string): boolean {
    if (!path.startsWith("/") || path.startsWith("//")) return false
    if (/[\r\n\0\\]/.test(path)) return false
    let decoded: string
    try {
        decoded = decodeURIComponent(path)
    } catch {
        return false
    }
    if (decoded.startsWith("//") || /[\r\n\0\\]/.test(decoded)) return false
    return !decoded.split("/").some((segment) => segment === "..")
}

export function sanitizeHeaderValue(value: string): string {
    return value.replace(/[\r\n\0]/g, "").trim()
}

export function parseDevPortRange(raw?: string): readonly [number, number] | false | undefined {
    if (!raw) return undefined
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === "false" || trimmed === "off" || trimmed === "none") return false
    const match = /^(\d{1,5})\s*-\s*(\d{1,5})$/.exec(trimmed)
    if (!match) return undefined
    const start = Number(match[1])
    const end = Number(match[2])
    if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < 1 ||
        end > 65_535 ||
        start > end
    ) {
        return undefined
    }
    return [start, end] as const
}

export function parseSeedsList(raw?: string): string[] {
    if (!raw) return []
    const out: string[] = []
    for (const part of raw.split(",")) {
        const normalized = normalizeBaseUrl(part.trim())
        if (normalized) out.push(normalized)
    }
    return out
}

export function parseUdpPort(raw?: string): number | false | undefined {
    if (!raw) return undefined
    const trimmed = raw.trim().toLowerCase()
    if (trimmed === "false" || trimmed === "off" || trimmed === "none" || trimmed === "0") {
        return false
    }
    const parsed = Number(trimmed)
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65_535) return undefined
    return parsed
}

export function extractClientIp(
    request: Request,
    server?: { requestIP?: (request: Request) => { address: string } | null } | null,
    trustProxyHeaders = false,
): string {
    if (trustProxyHeaders) {
        const cf = request.headers.get("cf-connecting-ip")?.trim()
        if (cf) return sanitizeHeaderValue(cf)
        const real = request.headers.get("x-real-ip")?.trim()
        if (real) return sanitizeHeaderValue(real)
        const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim()
        if (xff) return sanitizeHeaderValue(xff)
    }

    const peer = server?.requestIP?.(request)?.address?.trim()
    return peer && peer.length > 0 ? peer : "unknown"
}
