import { inAotBuild } from "elysia"
import type { RoleDefinition } from "../auth-core/index.ts"
import type { AppClient } from "../discovery/types.ts"

export interface SyncAppRolesOptions {
    appId: string
    roles: readonly RoleDefinition[]
    appClient: Pick<AppClient, "fetch">
    logger?: {
        info(message: string, properties?: Record<string, unknown>): void
        warning(message: string, properties?: Record<string, unknown>): void
    }
    delaysMs?: readonly number[]
}

/**
 * Syncs an app's role definitions to Eleuthia on startup via HMAC-signed peer RPC.
 * Retries briefly while discovery initializes or Eleuthia comes online; fails softly.
 */
export async function syncAppRoles({
    appId,
    roles,
    appClient,
    logger,
    delaysMs = [1_000, 2_000, 4_000, 8_000, 15_000],
}: SyncAppRolesOptions): Promise<void> {
    if (inAotBuild() || roles.length === 0) return
    const payload = JSON.stringify({
        roles: roles.map((r) => ({
            name: r.id,
            description: r.description,
            permissions: r.permissions,
        })),
    })

    for (let attempt = 0; attempt <= delaysMs.length; attempt++) {
        await Bun.sleep(attempt > 0 ? delaysMs[attempt - 1]! : 500)
        let res: Awaited<ReturnType<AppClient["fetch"]>> | null = null
        try {
            res = await appClient.fetch("eleuthia", `/roles/apps/${appId}`, {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: payload,
                timeoutMs: 10_000,
                waitForDiscovery: true,
                waitTimeoutMs: 5_000,
            })
        } catch (err) {
            if (attempt === delaysMs.length) {
                logger?.warning("Could not sync roles to Eleuthia: {error}", { error: err })
                return
            }
            continue
        }
        if (res.ok) {
            logger?.info("Synced {count} roles to Eleuthia", { count: roles.length })
            return
        }
        const retryable = res.status === 502 || res.status === 503 || res.status === 504
        if (!retryable || attempt === delaysMs.length) {
            logger?.warning("Could not sync roles to Eleuthia ({status})", {
                status: res.status,
            })
            return
        }
    }
}
