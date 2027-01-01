import { treaty, type Treaty } from "@elysia/eden"
import { createAuthFetch } from "@NamelessLiberty/eleuthia-lib/auth-fetch"
import type { App as TemplateApp } from "../../Elysia/src/app"
import { appMeta } from "./config"

/** Discovery proxy header that routes `/elysia/*` requests to this app's backend. */
export const TARGET_APP_HEADER = "x-target-app"
export const APP_ID = appMeta.id

export interface CreateAppTreatyOptions {
  targetAppId?: string
  headers?: Record<string, string>
  fetcher?: typeof globalThis.fetch
  autoRefresh?: boolean
}

function resolveTreatyBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/$/, "")
  if (normalized.startsWith("http://") || normalized.startsWith("https://")) {
    return normalized
  }
  const path = normalized.startsWith("/") ? normalized : `/${normalized}`
  if (typeof window !== "undefined") {
    return `${window.location.origin}${path}`
  }
  return `http://127.0.0.1:10000${path}`
}

export type AppTreatyClient = Treaty.Create<TemplateApp>

export function createAppTreaty(
  baseUrl = "/elysia",
  options: CreateAppTreatyOptions = {},
): AppTreatyClient {
  const resolvedBaseUrl = resolveTreatyBaseUrl(baseUrl)
  const fetcher = createAuthFetch({
    baseUrl: resolvedBaseUrl,
    fetcher: options.fetcher,
    autoRefresh: options.autoRefresh,
  })
  return treaty<TemplateApp>(resolvedBaseUrl, {
    headers: {
      [TARGET_APP_HEADER]: options.targetAppId ?? APP_ID,
      ...options.headers,
    },
    fetcher,
    fetch: {
      credentials: "include",
    },
  }) as unknown as AppTreatyClient
}

export function extractTreatyErrorMessage(
  err: { status?: unknown; value?: unknown } | null | undefined,
  fallback: string,
): string {
  if (!err) return fallback
  if (err.status === 429) {
    if (
      err.value &&
      typeof err.value === "object" &&
      "error" in err.value &&
      typeof err.value.error === "string"
    ) {
      return err.value.error
    }
    return "Too many requests. Please wait a moment and try again."
  }
  if (typeof err.value === "string" && err.value.trim()) {
    return err.value
  }
  if (err.value && typeof err.value === "object") {
    const obj = err.value as { error?: unknown; message?: unknown; summary?: unknown }
    if (typeof obj.error === "string" && obj.error.trim()) return obj.error
    if (typeof obj.message === "string" && obj.message.trim()) return obj.message
    if (typeof obj.summary === "string" && obj.summary.trim()) return obj.summary
  }
  return fallback
}
