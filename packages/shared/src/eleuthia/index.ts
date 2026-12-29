import { Elysia, t } from "elysia"
import { authGuardPlugin } from "../auth-core/index.ts"
import type { AppClient } from "../discovery/types.ts"

export interface PeerLogger {
    warning(message: string, properties?: Record<string, unknown>): void
}

export interface PeerUserProfile {
    id: string
    username: string
    displayName: string | null
    avatarUrl: string | null
}

export interface SendEleuthiaNotificationOptions {
    userId: string
    tag?: string
    title: string
    body?: string
    link?: string
    priority?: "none" | "low" | "medium" | "high" | "ultra"
    blocks?: unknown[]
    callbackAction?: string
    callbackPath?: string
}

/**
 * Exact username/email lookup against Eleuthia's internal peer endpoint.
 * Never lists or enumerates users.
 */
export async function lookupEleuthiaUser(
    appClient: Pick<AppClient, "fetch">,
    identifier: string,
    logger?: PeerLogger,
): Promise<PeerUserProfile | null> {
    const trimmed = identifier.trim()
    if (!trimmed) return null
    try {
        const res = await appClient.fetch<{ user: PeerUserProfile | null }>(
            "eleuthia",
            "/internal/users/lookup",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ identifier: trimmed }),
                waitForDiscovery: true,
                waitTimeoutMs: 1500,
            },
        )
        if (!res.ok) {
            logger?.warning("Eleuthia user lookup returned {status}", { status: res.status })
            return null
        }
        return res.data?.user ?? null
    } catch (err) {
        logger?.warning("Eleuthia user lookup failed: {error}", { error: err })
        return null
    }
}

/**
 * Batch-resolves Eleuthia user display profiles by user ID (chunked in groups of 100).
 */
export async function fetchEleuthiaUsersByIds(
    appClient: Pick<AppClient, "fetch">,
    userIds: readonly string[],
    logger?: PeerLogger,
): Promise<Map<string, PeerUserProfile>> {
    const map = new Map<string, PeerUserProfile>()
    const unique = Array.from(new Set(userIds.filter(Boolean)))
    if (unique.length === 0) return map

    const chunks: string[][] = []
    for (let i = 0; i < unique.length; i += 100) {
        chunks.push(unique.slice(i, i + 100))
    }

    for (const chunk of chunks) {
        try {
            const res = await appClient.fetch<{ users: PeerUserProfile[] }>(
                "eleuthia",
                "/internal/users/batch",
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ userIds: chunk }),
                    waitForDiscovery: true,
                    waitTimeoutMs: 1500,
                },
            )
            if (res.ok && res.data?.users) {
                for (const u of res.data.users) {
                    map.set(u.id, u)
                }
            }
        } catch (err) {
            logger?.warning("Eleuthia batch user fetch failed: {error}", { error: err })
        }
    }

    return map
}

/**
 * Sends or tag-upserts a notification to a user through Eleuthia.
 * Fails softly so core app operations are never blocked if notifications are offline.
 */
export async function sendEleuthiaNotification(
    appClient: Pick<AppClient, "fetch">,
    appId: string,
    payload: SendEleuthiaNotificationOptions,
    logger?: PeerLogger,
): Promise<boolean> {
    try {
        const res = await appClient.fetch("eleuthia", "/notifications/send", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                ...payload,
                appId,
            }),
        })
        if (!res.ok) {
            logger?.warning("Notification dispatch failed ({status})", { status: res.status })
            return false
        }
        return true
    } catch (err) {
        logger?.warning("Notification dispatch threw: {error}", { error: err })
        return false
    }
}

export interface NotificationActionBody {
    notificationId: string
    userId: string
    actionId: string
    tag?: string | null
    payload?: Record<string, unknown>
}

export type NotificationActionResult =
    | { ok: true; status?: string; [key: string]: unknown }
    | { ok: false; httpStatus: number; error: string; code?: string }

export interface CreateNotificationActionRoutesOptions {
    name?: string
    prefix?: string
    onAction: (body: NotificationActionBody) => Promise<NotificationActionResult>
}

/**
 * Creates an HMAC-protected internal route plugin that receives interactive
 * notification callbacks from Eleuthia (`POST /notifications/action`).
 */
export function createNotificationActionRoutes(options: CreateNotificationActionRoutesOptions) {
    return new Elysia({
        name: options.name ?? "eleuthia-notification-callbacks",
        prefix: options.prefix ?? "/notifications",
    })
        .use(authGuardPlugin)
        .post(
            "/action",
            {
                public: true,
                internalOnly: true,
                body: t.Object({
                    notificationId: t.String({ minLength: 1 }),
                    userId: t.String({ minLength: 1 }),
                    actionId: t.String({ minLength: 1 }),
                    tag: t.Optional(t.Union([t.String(), t.Null()])),
                    payload: t.Optional(t.Record(t.String(), t.Unknown())),
                }),
                detail: { hide: true },
            },
            async ({ body, status }) => {
                const result = await options.onAction(body)
                if (!result.ok) {
                    return status(result.httpStatus as 400 | 403 | 404 | 409 | 500, {
                        error: result.error,
                        ...(result.code ? { code: result.code } : {}),
                    })
                }
                return result
            },
        )
}
