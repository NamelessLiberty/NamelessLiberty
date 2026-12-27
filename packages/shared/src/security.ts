import { Elysia } from "elysia"

export interface SecurityHeadersOptions {
    frameOptions?: "DENY" | "SAMEORIGIN" | false
    referrerPolicy?: string | false
    permissionsPolicy?: string | false
    hsts?: boolean
    cacheControl?: string | false
    contentSecurityPolicy?: string | false
    cspExcludedPaths?: readonly string[]
}

const DEFAULT_CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'self'"

export function securityHeadersPlugin(options: SecurityHeadersOptions = {}) {
    const {
        frameOptions = "DENY",
        referrerPolicy = "strict-origin-when-cross-origin",
        permissionsPolicy = "camera=(), microphone=(), geolocation=()",
        hsts = true,
        cacheControl = false,
        contentSecurityPolicy = DEFAULT_CSP,
        cspExcludedPaths = ["/openapi"],
    } = options

    const baseHeaders: Record<string, string> = {
        "x-content-type-options": "nosniff",
        "x-permitted-cross-domain-policies": "none",
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-site",
    }

    if (frameOptions) baseHeaders["x-frame-options"] = frameOptions
    if (referrerPolicy) baseHeaders["referrer-policy"] = referrerPolicy
    if (permissionsPolicy) baseHeaders["permissions-policy"] = permissionsPolicy
    if (hsts) baseHeaders["strict-transport-security"] = "max-age=31536000; includeSubDomains"

    return new Elysia({ name: "security-headers" })
        .headers(baseHeaders)
        .onAfterHandle("global", ({ path, set }) => {
            if (cacheControl && !set.headers["cache-control"]) {
                set.headers["cache-control"] = cacheControl
            }
            if (!contentSecurityPolicy) return
            if (cspExcludedPaths.some((excluded) => path === excluded || path.startsWith(`${excluded}/`))) {
                return
            }
            set.headers["content-security-policy"] = contentSecurityPolicy
        })
}
