import {
    generateHexId,
    hasPermission,
    normalizeAppId,
} from "../../auth-core/index.ts"
import type { AuthStorageAdapter, StoredRoleRecord } from "../adapter.ts"

export interface RoleDto {
    id: string
    appId: string | null
    name: string
    description: string | null
    permissions: string[]
    createdAt: string
    updatedAt: string
}

export interface EffectiveAccessDto {
    appId: string | null
    roles: string[]
    permissions: string[]
    roleDetails: RoleDto[]
}

function serializeRole(row: StoredRoleRecord): RoleDto {
    return {
        id: row.id,
        appId: row.appId ?? null,
        name: row.name,
        description: row.description ?? null,
        permissions: [...row.permissions],
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    }
}

function normalizeRoleName(raw: string): string {
    return raw.trim().toLowerCase().replace(/\s+/g, "-")
}

function normalizePermissions(perms: readonly string[]): string[] {
    return [...new Set(perms.map((p) => p.trim()).filter(Boolean))]
}

function sortRoles(roles: RoleDto[]): RoleDto[] {
    return [...roles].sort((a, b) => {
        if (a.appId === null && b.appId !== null) return -1
        if (a.appId !== null && b.appId === null) return 1
        const appCmp = (a.appId ?? "").localeCompare(b.appId ?? "")
        if (appCmp !== 0) return appCmp
        return a.name.localeCompare(b.name)
    })
}

export function createRolesService(adapter: AuthStorageAdapter) {
    async function getUserAssignedRoles(userId: string): Promise<RoleDto[]> {
        const assignments = await adapter.listUserRoleAssignments(userId)
        const rows = await Promise.all(assignments.map((a) => adapter.findRoleById(a.roleId)))
        return sortRoles(
            rows.filter((r): r is StoredRoleRecord => r !== null).map(serializeRole),
        )
    }

    async function getUserAccess(
        userId: string,
        appIdRaw?: string | null,
    ): Promise<EffectiveAccessDto> {
        const appId = normalizeAppId(appIdRaw)
        const assigned = await getUserAssignedRoles(userId)
        const effective = assigned.filter(
            (r) => r.appId === null || (appId !== null && r.appId === appId),
        )
        const roleSet = new Set<string>()
        const permSet = new Set<string>()
        for (const role of effective) {
            roleSet.add(role.name)
            for (const p of role.permissions) permSet.add(p)
        }
        return {
            appId,
            roles: [...roleSet],
            permissions: [...permSet],
            roleDetails: effective,
        }
    }

    async function checkPermission(userId: string, permission: string, appIdRaw?: string | null) {
        const access = await getUserAccess(userId, appIdRaw)
        return {
            allowed: hasPermission(access.permissions, permission),
            appId: access.appId,
            roles: access.roles,
            permissions: access.permissions,
        }
    }

    async function listRoles(options: { appId?: string; includeGlobal?: boolean } = {}) {
        const all = sortRoles((await adapter.listRoles()).map(serializeRole))
        if (options.appId === undefined) return all
        const normalized = normalizeAppId(options.appId)
        if (normalized === null) return all.filter((r) => r.appId === null)
        const includeGlobal = options.includeGlobal !== false
        return all.filter((r) => r.appId === normalized || (includeGlobal && r.appId === null))
    }

    async function createRole(input: {
        appId?: string | null
        name: string
        description?: string | null
        permissions: readonly string[]
    }): Promise<
        | { ok: true; role: RoleDto }
        | { ok: false; code: "BAD_REQUEST" | "CONFLICT"; message: string }
    > {
        const appId = normalizeAppId(input.appId)
        const name = normalizeRoleName(input.name)
        if (!name) return { ok: false, code: "BAD_REQUEST", message: "Role name cannot be empty" }
        const existing = await adapter.findRoleByScopeAndName(appId, name)
        if (existing) {
            return {
                ok: false,
                code: "CONFLICT",
                message: `Role "${name}" already exists in ${appId ? `app "${appId}"` : "global scope"}`,
            }
        }
        const created = await adapter.createRole({
            id: generateHexId(),
            appId,
            name,
            description: input.description?.trim() || null,
            permissions: normalizePermissions(input.permissions),
        })
        return { ok: true, role: serializeRole(created) }
    }

    async function updateRole(
        roleId: string,
        input: { name?: string; description?: string | null; permissions?: readonly string[] },
    ): Promise<
        | { ok: true; role: RoleDto }
        | { ok: false; code: "NOT_FOUND" | "BAD_REQUEST" | "CONFLICT"; message: string }
    > {
        const existing = await adapter.findRoleById(roleId)
        if (!existing) return { ok: false, code: "NOT_FOUND", message: "Role not found" }

        const nextName = input.name !== undefined ? normalizeRoleName(input.name) : existing.name
        if (!nextName) return { ok: false, code: "BAD_REQUEST", message: "Role name cannot be empty" }

        if (nextName !== existing.name) {
            const dup = await adapter.findRoleByScopeAndName(existing.appId, nextName)
            if (dup && dup.id !== existing.id) {
                return { ok: false, code: "CONFLICT", message: `Role "${nextName}" already exists` }
            }
        }

        const updated = await adapter.updateRole(roleId, {
            name: nextName,
            description:
                input.description !== undefined
                    ? input.description?.trim() || null
                    : existing.description,
            permissions:
                input.permissions !== undefined
                    ? normalizePermissions(input.permissions)
                    : existing.permissions,
        })
        if (!updated) return { ok: false, code: "NOT_FOUND", message: "Role not found" }
        return { ok: true, role: serializeRole(updated) }
    }

    async function deleteRole(roleId: string): Promise<boolean> {
        return adapter.deleteRole(roleId)
    }

    async function syncAppRoles(
        appIdRaw: string,
        roles: ReadonlyArray<{ name: string; description?: string | null; permissions: readonly string[] }>,
    ) {
        const appId = normalizeAppId(appIdRaw)
        if (!appId) return { ok: false as const, message: "A valid appId is required" }

        const synced: RoleDto[] = []
        for (const def of roles) {
            const name = normalizeRoleName(def.name)
            if (!name) continue
            const permissions = normalizePermissions(def.permissions)
            const description = def.description?.trim() || null
            const existing = await adapter.findRoleByScopeAndName(appId, name)
            if (existing) {
                const updated = await adapter.updateRole(existing.id, { description, permissions })
                if (updated) synced.push(serializeRole(updated))
            } else {
                const created = await adapter.createRole({
                    id: generateHexId(),
                    appId,
                    name,
                    description,
                    permissions,
                })
                synced.push(serializeRole(created))
            }
        }
        return { ok: true as const, appId, roles: sortRoles(synced) }
    }

    async function assignRoleToUser(userId: string, roleId: string) {
        const [user, role] = await Promise.all([
            adapter.findUserById(userId),
            adapter.findRoleById(roleId),
        ])
        if (!user) return { ok: false as const, code: "NOT_FOUND" as const, message: "User not found" }
        if (!role) return { ok: false as const, code: "NOT_FOUND" as const, message: "Role not found" }

        const created = await adapter.assignUserRole(userId, roleId, role.appId)
        const access = await getUserAccess(userId, role.appId)
        return { ok: true as const, created, role: serializeRole(role), access }
    }

    async function removeRoleFromUser(userId: string, roleId: string): Promise<boolean> {
        return adapter.removeUserRole(userId, roleId)
    }

    return {
        getUserAssignedRoles,
        getUserAccess,
        checkPermission,
        listRoles,
        createRole,
        updateRole,
        deleteRole,
        syncAppRoles,
        assignRoleToUser,
        removeRoleFromUser,
    }
}

export type RolesService = ReturnType<typeof createRolesService>
