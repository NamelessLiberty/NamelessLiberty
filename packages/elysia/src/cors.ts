import { cors } from "@elysia/cors"

export interface CorsPluginOptions {
  origin?: string | string[] | RegExp | boolean
}

const LOCALHOST_ORIGIN_REGEX = /^http:\/\/localhost(?::\d+)?$/

function normalizeOrigin(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === "*") return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    return parsed.origin
  } catch {
    return null
  }
}

function resolveDefaultOrigins(): (string | RegExp)[] | false {
  const allowed = new Set<string>()
  const rawList = Bun.env.CORS_ALLOWED_ORIGINS
  if (rawList) {
    for (const entry of rawList.split(",")) {
      const origin = normalizeOrigin(entry)
      if (origin) allowed.add(origin)
    }
  }
  if (Bun.env.APP_URL) {
    const appOrigin = normalizeOrigin(Bun.env.APP_URL)
    if (appOrigin) allowed.add(appOrigin)
  }

  const origins: (string | RegExp)[] = [...allowed]
  if (Bun.env.BUN_ENV !== "production") {
    origins.push(LOCALHOST_ORIGIN_REGEX)
  }

  return origins.length > 0 ? origins : false
}

export function corsPlugin(options?: CorsPluginOptions) {
  return cors({
    origin: options?.origin ?? resolveDefaultOrigins(),
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-api-key", "apikey", "x-service-secret"],
    exposeHeaders: ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"],
  })
}
