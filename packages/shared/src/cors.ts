import { networkInterfaces } from "node:os"

/**
 * Builds an origin validator allowing localhost, current device local/network IPs,
 * and an optional app URL including its subdomains.
 */
export function createOriginValidator(appUrl?: string) {
    const allowedHosts = new Set(["localhost", "127.0.0.1", "[::1]"])
    for (const iface of Object.values(networkInterfaces())) {
        for (const info of iface ?? []) {
            allowedHosts.add(info.family === "IPv6" ? `[${info.address}]` : info.address)
        }
    }

    let primaryHost: string | null = null
    if (appUrl) {
        try {
            const raw = appUrl.includes("://") ? appUrl : `https://${appUrl}`
            primaryHost = new URL(raw).hostname
        } catch {
            primaryHost = appUrl
        }
    }

    return function isAllowedOrigin(request: Request): boolean {
        const origin = request.headers.get("Origin")
        if (!origin) return false

        try {
            const { hostname } = new URL(origin)
            if (allowedHosts.has(hostname)) return true
            if (primaryHost && (hostname === primaryHost || hostname.endsWith(`.${primaryHost}`))) return true
            return false
        } catch {
            return false
        }
    }
}

/**
 * Composes multiple origin validators into a single predicate (true if any matches).
 */
export function createOriginValidators(appUrls: readonly (string | undefined)[]) {
    const validators = appUrls.map((url) => createOriginValidator(url))
    return function isAllowedOrigin(request: Request): boolean {
        return validators.some((validate) => validate(request))
    }
}
