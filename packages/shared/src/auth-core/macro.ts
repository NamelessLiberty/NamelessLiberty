import { Elysia, status as elysiaStatus, t } from "elysia"

type GuardStatus = typeof elysiaStatus
import { hasPermission, hasRole, hasScope } from "./permissions.ts"
import {
    getRequestAuthSession,
    markRequestProtected,
    markRequestPublic,
} from "./request-state.ts"
import type { DiscoveryLike } from "./types.ts"

export interface PermissionDefinition {
    id: string
    description: string
}

export interface RoleDefinition {
    id: string
    appId?: string | null
    description: string
    permissions: readonly string[]
}

export interface AuthGuardConfig {
    discovery?: DiscoveryLike | null
    allowServiceBypass?: boolean
}

export interface AuthOverrides {
    /** Disable `roles: [...]` checks globally (dev/debug). Default: `false`. */
    disableRoleChecks?: boolean
    /** Disable `permissions: [...]` checks globally (dev/debug). Default: `false`. */
    disablePermissionChecks?: boolean
    /** Ignore `public: true` / `auth: false` opt-outs so routes still require auth. Default: `false`. */
    disablePublic?: boolean
    /** Disable `defaultAuth` / `auth: true` / `interactive: true` checks globally (dev/debug). Default: `false`. */
    disableAuth?: boolean
}

const GLOBAL_OVERRIDES_KEY = Symbol.for("namelessliberty.auth.globalOverrides")

function getGlobalOverridesStore(): AuthOverrides {
    const g = globalThis as unknown as Record<PropertyKey, AuthOverrides | undefined>
    let store = g[GLOBAL_OVERRIDES_KEY]
    if (!store) {
        store = {}
        g[GLOBAL_OVERRIDES_KEY] = store
    }
    return store
}

/**
 * Sets process-wide auth override flags (e.g. from `app.ts`).
 * Passing an object replaces the active global override flags.
 */
export function setGlobalAuthOverrides(overrides: AuthOverrides): void {
    const store = getGlobalOverridesStore()
    store.disableRoleChecks = Boolean(overrides.disableRoleChecks)
    store.disablePermissionChecks = Boolean(overrides.disablePermissionChecks)
    store.disablePublic = Boolean(overrides.disablePublic)
    store.disableAuth = Boolean(overrides.disableAuth)
}

export function getGlobalAuthOverrides(): Readonly<AuthOverrides> {
    return { ...getGlobalOverridesStore() }
}

interface RequestAuthPolicy {
    discovery?: DiscoveryLike | null
    allowServiceBypass: boolean
    overrides?: AuthOverrides
}

const policyByRequest = new WeakMap<Request, RequestAuthPolicy>()

export function registerRequestAuthPolicy(
    request: Request,
    policy: {
        discovery?: DiscoveryLike | null
        allowServiceBypass?: boolean
        overrides?: AuthOverrides
    },
): void {
    policyByRequest.set(request, {
        discovery: policy.discovery ?? null,
        allowServiceBypass: policy.allowServiceBypass ?? true,
        overrides: policy.overrides,
    })
}

export function getEffectiveAuthOverrides(request: Request): AuthOverrides {
    const global = getGlobalOverridesStore()
    const local = policyByRequest.get(request)?.overrides
    return {
        disableRoleChecks: Boolean(local?.disableRoleChecks ?? global.disableRoleChecks),
        disablePermissionChecks: Boolean(
            local?.disablePermissionChecks ?? global.disablePermissionChecks,
        ),
        disablePublic: Boolean(local?.disablePublic ?? global.disablePublic),
        disableAuth: Boolean(local?.disableAuth ?? global.disableAuth),
    }
}

function isDirectPeer(request: Request): boolean {
    const policy = policyByRequest.get(request)
    if (policy?.discovery) return policy.discovery.isDirectPeerRequest(request)
    return Boolean(getRequestAuthSession(request)?.isService)
}

function isBypassAllowed(request: Request, isService?: boolean): boolean {
    const policy = policyByRequest.get(request)
    if (policy && !policy.allowServiceBypass) return false
    return Boolean(isService || getRequestAuthSession(request)?.isService)
}

/**
 * Builds OpenAPI reference schemas (`TSchema`) from permission and role catalogs
 * so they appear under `components.schemas` right alongside route models.
 */
export function buildRbacModelSchemas(options: {
    permissions: readonly PermissionDefinition[]
    roles?: readonly RoleDefinition[]
    prefix?: string
}) {
    const prefix = options.prefix ?? "Auth"
    const permSchema =
        options.permissions.length === 1
            ? t.Literal(options.permissions[0]!.id, {
                  description: options.permissions[0]!.description,
              })
            : options.permissions.length > 1
              ? t.Union(
                    options.permissions.map((p) =>
                        t.Literal(p.id, { description: p.description }),
                    ),
                    {
                        description: options.permissions
                            .map((p) => `- \`${p.id}\`: ${p.description}`)
                            .join("\n"),
                    },
                )
              : t.String({ description: "Registered permission identifier" })

    const roles = options.roles ?? []
    const roleSchema =
        roles.length === 1
            ? t.Literal(roles[0]!.id, {
                  description: `${roles[0]!.description} (${roles[0]!.permissions.join(", ")})`,
              })
            : roles.length > 1
              ? t.Union(
                    roles.map((r) =>
                        t.Literal(r.id, {
                            description: `${r.description} (${r.permissions.join(", ")})`,
                        }),
                    ),
                    {
                        description: roles
                            .map((r) => `- \`${r.id}\`: ${r.description} [${r.permissions.join(", ")}]`)
                            .join("\n"),
                    },
                )
              : t.String({ description: "Registered role identifier" })

    return {
        [`${prefix}.Permissions`]: permSchema,
        [`${prefix}.Roles`]: roleSchema,
    } as Record<string, typeof permSchema | typeof roleSchema>
}

export interface AuthGuardMacroOptions {
    getDiscovery?: () => DiscoveryLike | null | undefined
    allowServiceBypass?: boolean
}

/**
 * Creates a reusable Elysia v2 macro object providing declarative route guards
 * (`public`, `auth`, `interactive`, `allowApiKey`, `scopes`, `roles`, `permissions`,
 * `internalOnly`, `allowPeer`) that execute in `transform` / `beforeHandle` and
 * attach OpenAPI `detail` extension metadata (`x-public`, `x-permissions`, `x-roles`,
 * `x-scopes`, `x-internal-only`, `x-interactive-only`).
 */
export const authGuardMacros = {
    public(enabled: boolean) {
        if (!enabled) return
        return {
            detail: { "x-public": true } as Record<string, unknown>,
            transform({ request }: { request: Request }) {
                markRequestPublic(request)
            },
        }
    },
    auth(enabled: boolean) {
        if (enabled === false) {
            return {
                detail: { "x-public": true } as Record<string, unknown>,
                transform({ request }: { request: Request }) {
                    markRequestPublic(request)
                },
            }
        }
        return {
            detail: { "x-auth-required": true } as Record<string, unknown>,
            transform({ request }: { request: Request }) {
                markRequestProtected(request)
            },
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                if (getEffectiveAuthOverrides(request).disableAuth) return
                const session = getRequestAuthSession(request)
                if (isBypassAllowed(request, isService)) return
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
            },
        }
    },
    interactive(enabled: boolean) {
        if (!enabled) return
        return {
            detail: { "x-interactive-only": true } as Record<string, unknown>,
            beforeHandle({ request, status }: { request: Request; status: GuardStatus }) {
                if (getEffectiveAuthOverrides(request).disableAuth) return
                const session = getRequestAuthSession(request)
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
                if (session.kind === "apiKey") {
                    return status(403, { error: "Forbidden: API keys are not allowed for this endpoint" })
                }
            },
        }
    },
    allowApiKey(allowed: boolean) {
        if (allowed) return
        return {
            detail: { "x-allow-api-key": false } as Record<string, unknown>,
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                const session = getRequestAuthSession(request)
                if (isBypassAllowed(request, isService)) return
                if (session?.kind === "apiKey") {
                    return status(403, { error: "Forbidden: API keys are not allowed for this endpoint" })
                }
            },
        }
    },
    scopes(required: string | readonly string[]) {
        const list = Array.isArray(required) ? required : [required]
        if (list.length === 0) return
        return {
            detail: { "x-required-scopes": list } as Record<string, unknown>,
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                const session = getRequestAuthSession(request)
                if (isBypassAllowed(request, isService)) return
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
                if (!list.every((s) => hasScope(session.scopes, s))) {
                    return status(403, { error: `Forbidden: missing required scope (${list.join(", ")})` })
                }
            },
        }
    },
    roles(required: string | readonly string[]) {
        const list = Array.isArray(required) ? required : [required]
        if (list.length === 0) return
        return {
            detail: { "x-required-roles": list } as Record<string, unknown>,
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                if (getEffectiveAuthOverrides(request).disableRoleChecks) return
                const session = getRequestAuthSession(request)
                if (isBypassAllowed(request, isService)) return
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
                if (!list.some((r) => hasRole(session.roles, r))) {
                    return status(403, { error: `Forbidden: requires role ${list.join(" or ")}` })
                }
            },
        }
    },
    permissions(required: string | readonly string[]) {
        const list = Array.isArray(required) ? required : [required]
        if (list.length === 0) return
        return {
            detail: { "x-required-permissions": list } as Record<string, unknown>,
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                if (getEffectiveAuthOverrides(request).disablePermissionChecks) return
                const session = getRequestAuthSession(request)
                if (isBypassAllowed(request, isService)) return
                if (!session?.valid || !session.user) {
                    return status(401, { error: "Unauthorized" })
                }
                if (!list.some((p) => hasPermission(session.permissions, p))) {
                    return status(403, {
                        error: `Forbidden: requires permission ${list.join(" or ")}`,
                    })
                }
            },
        }
    },
    internalOnly(enabled: boolean) {
        if (!enabled) return
        return {
            detail: { "x-internal-only": true } as Record<string, unknown>,
            beforeHandle({ request, isService, status }: { request: Request; isService?: boolean; status: GuardStatus }) {
                if (!isService && !isDirectPeer(request)) {
                    return status(403, { error: "Forbidden: internal peer access required" })
                }
            },
        }
    },
}

/**
 * Shared singleton Elysia guard macro plugin.
 * Using a fixed plugin name ensures Elysia v2 deduplicates `.macro()` across
 * `eleuthiaSession`, `eleuthiaAuth`, and `eleuthiaOidc` without duplicate macro errors.
 */
export const authGuardPlugin = new Elysia({ name: "eleuthia-auth-guard-macros" }).macro(
    authGuardMacros,
)
