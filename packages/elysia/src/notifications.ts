import { createHash, timingSafeEqual } from "node:crypto"
import { Elysia, t } from "elysia"

export type NotificationPriority = "none" | "low" | "medium" | "high" | "ultra"

export type NotificationBlock =
  | {
      type: "progress"
      id: string
      label?: string
      value: number
      max?: number
    }
  | {
      type: "actionConfirm"
      id: string
      confirmLabel?: string
      denyLabel?: string
      confirmActionId: string
      denyActionId?: string
    }
  | {
      type: "actionInputs"
      id: string
      submitLabel?: string
      actionId: string
      fields: Array<{
        name: string
        label?: string
        placeholder?: string
        required?: boolean
        secret?: boolean
      }>
    }
  | {
      type: "actionSelect"
      id: string
      label?: string
      actionId: string
      options: Array<{ label: string; value: string }>
    }
  | {
      type: "actionButton"
      id: string
      label: string
      actionId: string
      variant?: "default" | "outline" | "destructive"
    }

export interface SendNotificationPayload {
  userId: string
  appId: string
  tag?: string
  title: string
  body?: string
  icon?: string
  image?: string
  link?: string
  priority?: NotificationPriority
  blocks?: NotificationBlock[]
  callbackAction?: string
  callbackPath?: string
  expiresAt?: string
}

export interface NotificationActionContext {
  notificationId: string
  userId: string
  appId: string
  actionId: string
  tag?: string | null
  payload: Record<string, unknown>
}

export type NotificationActionHandler = (ctx: NotificationActionContext) => Promise<void> | void

export interface NotificationsActionsPluginOptions {
  appId: string
  internalSecret: string
  actions: Record<string, NotificationActionHandler>
}

const HTTP_ACCEPTED = 202
const HTTP_UNAUTHORIZED = 401
const HTTP_NOT_FOUND = 404

function safeSecretEqual(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a, "utf8").digest()
  const hashB = createHash("sha256").update(b, "utf8").digest()
  return timingSafeEqual(hashA, hashB)
}

/**
 * Mounts `POST /<appId>/notifications/action` protected by `x-service-secret`.
 * Dispatches registered action handlers fire-and-forget so Eleuthia never blocks.
 */
export function notificationsActionsPlugin({
  appId,
  internalSecret,
  actions,
}: NotificationsActionsPluginOptions) {
  return new Elysia({ name: `notifications-actions-${appId}`, prefix: `/${appId}/notifications` }).post(
    "/action",
    {
      body: t.Object({
        notificationId: t.String({ minLength: 1 }),
        userId: t.String({ minLength: 1 }),
        actionId: t.String({ minLength: 1 }),
        tag: t.Optional(t.Union([t.String(), t.Null()])),
        payload: t.Optional(t.Record(t.String(), t.Unknown())),
      }),
      detail: { summary: "Execute a notification callback action", tags: ["Notifications"] },
    },
    async ({ body, headers, set }) => {
      const provided = headers["x-service-secret"] ?? ""
      if (!internalSecret || !safeSecretEqual(provided, internalSecret)) {
        set.status = HTTP_UNAUTHORIZED
        return { error: "Unauthorized" }
      }

      const handler = actions[body.actionId]
      if (!handler) {
        set.status = HTTP_NOT_FOUND
        return { error: `Unknown notification action: ${body.actionId}` }
      }

      void Promise.resolve(
        handler({
          notificationId: body.notificationId,
          userId: body.userId,
          appId,
          actionId: body.actionId,
          tag: body.tag ?? null,
          payload: body.payload ?? {},
        })
      ).catch((err) => {
        console.error(`[notifications:${appId}] action "${body.actionId}" failed:`, err)
      })

      set.status = HTTP_ACCEPTED
      return { accepted: true, actionId: body.actionId }
    }
  )
}

/**
 * Helper for any NamelessLiberty backend to send or tag-upsert a notification via Eleuthia.
 */
export async function sendNotification(
  eleuthiaUrl: string,
  internalSecret: string,
  payload: SendNotificationPayload
): Promise<{ ok: boolean; status: number; id?: string }> {
  const base = eleuthiaUrl.replace(/\/$/, "")
  const res = await fetch(`${base}/eleuthia/notifications/send`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-service-secret": internalSecret,
    },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    return { ok: false, status: res.status }
  }
  const data = (await res.json().catch(() => ({}))) as { notification?: { id?: string } }
  return { ok: true, status: res.status, id: data.notification?.id }
}
