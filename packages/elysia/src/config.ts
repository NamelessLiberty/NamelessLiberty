import { createHash, timingSafeEqual } from "node:crypto"
import { RedisClient } from "bun"
import { Elysia, t } from "elysia"
import type { AnySchema, UnwrapSchema } from "elysia"
import { DEFAULT_RATE_LIMIT, DEFAULT_RATE_LIMIT_WINDOW_MS, MIN_RATE_LIMIT, MIN_RATE_LIMIT_WINDOW_MS } from "./constants"

const HTTP_UNAUTHORIZED = 401
const HTTP_FORBIDDEN = 403

function matchesSecret(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false
  const a = createHash("sha256").update(provided, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

export const rateLimitConfigSchema = t.Object({
  limit: t.Number({ minimum: MIN_RATE_LIMIT }),
  windowMs: t.Number({ minimum: MIN_RATE_LIMIT_WINDOW_MS }),
})

export const DEFAULT_RATE_LIMIT_CONFIG = {
  limit: DEFAULT_RATE_LIMIT,
  windowMs: DEFAULT_RATE_LIMIT_WINDOW_MS,
}

export const baseConfigProperties = {
  rateLimit: rateLimitConfigSchema,
}

export const baseConfigSchema = t.Object(baseConfigProperties)

export const BASE_CONFIG_DEFAULTS = {
  rateLimit: DEFAULT_RATE_LIMIT_CONFIG,
}

export interface ConfigRecord {
  id: string
  settings: unknown
  updatedAt: Date
}

export interface ConfigStore {
  findById: (id: string) => Promise<ConfigRecord | null>
  upsert: (id: string, settings: Record<string, unknown>) => Promise<ConfigRecord>
}

export interface CreateConfigPluginOptions<T extends AnySchema> {
  appId: string
  schema: T
  defaults: UnwrapSchema<T>
  store: ConfigStore
  serviceSecret?: string
  authorize?: (request: Request) => boolean | Promise<boolean>
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val)
}

function mergeMissingDefaults(defaults: Record<string, unknown>, existing: Record<string, unknown>): { merged: Record<string, unknown>; changed: boolean } {
  let changed = false
  const merged: Record<string, unknown> = { ...existing }

  for (const [key, defaultVal] of Object.entries(defaults)) {
    const existingVal = merged[key]
    if (existingVal === undefined) {
      merged[key] = defaultVal
      changed = true
    } else if (isPlainObject(defaultVal) && isPlainObject(existingVal)) {
      const nested = mergeMissingDefaults(defaultVal, existingVal)
      if (nested.changed) {
        merged[key] = nested.merged
        changed = true
      }
    }
  }

  return { merged, changed }
}

export function createConfigPlugin<T extends AnySchema>({
  appId,
  schema,
  defaults,
  store,
  serviceSecret,
  authorize,
}: CreateConfigPluginOptions<T>) {
  const channel = `${appId}:config:updated`

  async function requireAuthorized(request: Request): Promise<Response | undefined> {
    if (authorize) {
      const allowed = await authorize(request)
      if (!allowed) return Response.json({ error: "Forbidden" }, { status: HTTP_FORBIDDEN })
      return undefined
    }
    const expected = serviceSecret ?? Bun.env.INTERNAL_SERVICE_SECRET
    if (!matchesSecret(request.headers.get("x-service-secret"), expected)) {
      return Response.json({ error: "Unauthorized" }, { status: HTTP_UNAUTHORIZED })
    }
    return undefined
  }

  const responseSchema = t.Object({
    id: t.String(),
    settings: schema,
    updatedAt: t.String(),
  })

  type ConfigResponse = {
    id: string
    settings: UnwrapSchema<T>
    updatedAt: string
  }

  let cached: ConfigResponse | null = null
  let publisher: RedisClient | null = null
  let subscriber: RedisClient | null = null

  function format(row: ConfigRecord): ConfigResponse {
    const raw = isPlainObject(row.settings) ? row.settings : {}
    const { merged } = mergeMissingDefaults(defaults as Record<string, unknown>, raw)
    return {
      id: row.id,
      settings: merged as UnwrapSchema<T>,
      updatedAt: row.updatedAt.toISOString(),
    }
  }

  async function refresh(): Promise<ConfigResponse> {
    const existing = await store.findById(appId)
    if (!existing) {
      const created = await store.upsert(appId, defaults as Record<string, unknown>)
      cached = format(created)
      return cached
    }

    const raw = isPlainObject(existing.settings) ? existing.settings : {}
    const { merged, changed } = mergeMissingDefaults(defaults as Record<string, unknown>, raw)
    const row = changed ? await store.upsert(appId, merged) : existing
    cached = format(row)
    return cached
  }

  async function initSync(redisUrl?: string): Promise<void> {
    await refresh()
    if (!redisUrl) return
    publisher = new RedisClient(redisUrl)
    subscriber = new RedisClient(redisUrl)
    await subscriber.subscribe(channel, () => {
      void refresh()
    })
  }

  async function getConfig(): Promise<ConfigResponse> {
    if (cached) return cached
    return refresh()
  }

  function getCached(): ConfigResponse | null {
    return cached
  }

  async function updateConfig(settings: UnwrapSchema<T>): Promise<ConfigResponse> {
    const row = await store.upsert(appId, settings as Record<string, unknown>)
    const formatted = format(row)
    cached = formatted
    if (publisher) {
      await publisher.publish(channel, "1")
    }
    return formatted
  }

  const plugin = new Elysia({
    name: `${appId}-config`,
    prefix: "/config",
  })
    .onBeforeHandle("local", ({ request }) => requireAuthorized(request))
    .get(
      "/",
      {
        response: responseSchema,
        detail: {
          summary: "Get current runtime config",
          tags: ["Config"],
        },
      },
      () => getConfig() as never
    )
    .post(
      "/",
      {
        body: t.Object({
          settings: schema,
        }),
        response: responseSchema,
        detail: {
          summary: "Update runtime config",
          tags: ["Config"],
        },
      },
      (({ body }: { body: { settings: UnwrapSchema<T> } }) => updateConfig(body.settings)) as never
    )

  return {
    plugin,
    initSync,
    getConfig,
    getCached,
    updateConfig,
    refresh,
  }
}
