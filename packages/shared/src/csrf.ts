import { Elysia } from "elysia"

export interface CsrfOptions {
    isAllowedOrigin: (request: Request) => boolean
    methods?: readonly string[]
    /**
     * Optional hook allowing HMAC-authenticated inter-app peer requests
     * (`direct` and entry-verified `proxy`) to bypass origin CSRF checks.
     */
    isTrustedRequest?: (request: Request) => boolean
    /**
     * Optional list of path prefixes/exact paths exempt from CSRF checks
     * (e.g. stateless OAuth token/revoke/introspect/device endpoints).
     */
    ignorePaths?: readonly string[]
}

const DEFAULT_PROTECTED_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
const ALLOWED_FETCH_SITES = new Set(["same-origin", "same-site"])

function isIgnoredPath(request: Request, ignorePaths?: readonly string[]): boolean {
    if (!ignorePaths || ignorePaths.length === 0) return false
    let pathname: string
    try {
        pathname = new URL(request.url).pathname
    } catch {
        return false
    }
    for (const p of ignorePaths) {
        if (pathname === p || pathname.startsWith(p.endsWith("/") ? p : `${p}/`)) {
            return true
        }
    }
    return false
}

/**
 * Validates that a mutating, cookie-bearing browser request originates from
 * an allowed origin or same-origin/same-site fetch context.
 * Returns `true` when the request is allowed, `false` when it should be rejected with 403.
 */
export function verifyCsrfOrigin(
    request: Request,
    isAllowedOrigin: (request: Request) => boolean,
    methods: ReadonlySet<string> = DEFAULT_PROTECTED_METHODS,
): boolean {
    if (!methods.has(request.method.toUpperCase())) return true
    if (!request.headers.get("cookie")) return true

    const origin = request.headers.get("origin")
    if (origin) {
        return isAllowedOrigin(request)
    }

    const fetchSite = request.headers.get("sec-fetch-site")
    if (fetchSite && ALLOWED_FETCH_SITES.has(fetchSite)) return true

    return false
}

export function csrfPlugin({ isAllowedOrigin, methods, isTrustedRequest, ignorePaths }: CsrfOptions) {
    const protectedMethods = methods
        ? new Set(methods.map((m) => m.toUpperCase()))
        : DEFAULT_PROTECTED_METHODS

    return new Elysia({ name: "csrf" }).onBeforeHandle("global", ({ request, status }) => {
        if (isTrustedRequest?.(request)) return
        if (isIgnoredPath(request, ignorePaths)) return
        if (verifyCsrfOrigin(request, isAllowedOrigin, protectedMethods)) return

        return status(403, "Forbidden")
    })
}
