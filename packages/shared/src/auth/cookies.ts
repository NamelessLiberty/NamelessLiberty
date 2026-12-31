import type { TokenPrefixConfig } from "../auth-core/index.ts"

export interface CookieEntryLike {
    value?: unknown
    set?: (options: Record<string, unknown>) => void
    remove?: () => void
}

export type CookieBag = Record<string, CookieEntryLike | undefined>

export interface CookieOptionsConfig {
    tokenConfig: TokenPrefixConfig
    baseDomain: string
    isProd: boolean
    refreshCookiePath?: string
}

function isLocalOrIpHost(domain: string): boolean {
    const clean = domain.trim().toLowerCase()
    if (!clean || clean === "localhost" || clean === "127.0.0.1" || clean === "::1") return true
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return true
    if (clean.startsWith("[") && clean.endsWith("]")) return true
    return false
}

export function resolveAccessCookieDomain(baseDomain: string): string | undefined {
    const clean = baseDomain.trim().toLowerCase().replace(/^\.+/, "")
    if (isLocalOrIpHost(clean)) return undefined
    return `.${clean}`
}

export function setAuthCookies(
    cookie: CookieBag,
    config: CookieOptionsConfig,
    tokens: {
        accessToken: string
        refreshToken: string
        accessTtlSeconds: number
        refreshTtlSeconds: number
    },
): void {
    const domain = resolveAccessCookieDomain(config.baseDomain)
    const refreshPath = config.refreshCookiePath ?? "/auth"

    // Shared across *.nl.com subdomains so sibling apps verify locally via JWKS
    cookie[config.tokenConfig.accessCookieName]?.set?.({
        value: tokens.accessToken,
        httpOnly: true,
        secure: config.isProd,
        sameSite: "lax",
        path: "/",
        ...(domain ? { domain } : {}),
        maxAge: tokens.accessTtlSeconds,
    })

    // Shared across *.domain subdomains so sibling apps can proxy /auth/refresh via discovery
    cookie[config.tokenConfig.refreshCookieName]?.set?.({
        value: tokens.refreshToken,
        httpOnly: true,
        secure: config.isProd,
        sameSite: "lax",
        path: refreshPath,
        ...(domain ? { domain } : {}),
        maxAge: tokens.refreshTtlSeconds,
    })
}

export function clearAuthCookies(cookie: CookieBag, config: CookieOptionsConfig): void {
    const domain = resolveAccessCookieDomain(config.baseDomain)
    const refreshPath = config.refreshCookiePath ?? "/auth"

    cookie[config.tokenConfig.accessCookieName]?.set?.({
        value: "",
        httpOnly: true,
        secure: config.isProd,
        sameSite: "lax",
        path: "/",
        ...(domain ? { domain } : {}),
        maxAge: 0,
    })

    cookie[config.tokenConfig.refreshCookieName]?.set?.({
        value: "",
        httpOnly: true,
        secure: config.isProd,
        sameSite: "lax",
        path: refreshPath,
        ...(domain ? { domain } : {}),
        maxAge: 0,
    })
}
