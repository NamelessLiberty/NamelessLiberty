export function hasRole(userRoles: readonly string[], required: string): boolean {
    if (userRoles.includes("*")) return true
    return userRoles.includes(required)
}

export function hasPermission(userPermissions: readonly string[], required: string): boolean {
    if (userPermissions.includes("*")) return true
    if (userPermissions.includes(required)) return true
    for (const perm of userPermissions) {
        if (perm.endsWith(".*")) {
            const prefix = perm.slice(0, -1)
            if (required.startsWith(prefix)) return true
        }
        if (perm.endsWith(":*")) {
            const prefix = perm.slice(0, -1)
            if (required.startsWith(prefix)) return true
        }
    }
    return false
}

export function hasScope(grantedScopes: readonly string[], required: string): boolean {
    if (grantedScopes.includes("*")) return true
    if (grantedScopes.includes(required)) return true
    for (const s of grantedScopes) {
        if (s.endsWith(":*") || s.endsWith(".*")) {
            const prefix = s.slice(0, -1)
            if (required.startsWith(prefix)) return true
        }
    }
    return false
}

export function parseScopeString(scope?: string | null): string[] {
    if (!scope?.trim()) return []
    return [...new Set(scope.trim().split(/\s+/).filter(Boolean))]
}

export function normalizeAppId(appId?: string | null): string | null {
    const clean = appId?.trim().toLowerCase()
    return clean ? clean : null
}
