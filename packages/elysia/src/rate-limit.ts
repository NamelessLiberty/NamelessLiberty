import { createHash, timingSafeEqual } from "node:crypto"
import { Elysia } from "elysia"
import { hmac, ip, MemoryRateLimitStore } from "elysia-nazli"
import { HTTP_TOO_MANY_REQUESTS, MS_PER_SECOND } from "./constants"

export interface RateLimitRuleConfig {
  limit: number
  windowMs: number
  keyPrefix?: string
}

export interface DynamicRateLimitOptions {
  secret: string
  internalSecret?: string
  getConfig: (ctx: { path: string; method: string }) => RateLimitRuleConfig
}

function matchesSecret(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false
  const a = createHash("sha256").update(provided, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

export function dynamicRateLimitPlugin({ secret, internalSecret, getConfig }: DynamicRateLimitOptions) {
  const store = new MemoryRateLimitStore()
  const resolveKey = hmac("rl", ip(), { secret })

  return new Elysia({ name: "dynamic-rate-limit" }).onBeforeHandle("global", async (ctx) => {
    const providedSecret = ctx.request.headers.get("x-service-secret")
    if (matchesSecret(providedSecret, internalSecret)) return

    const key = await resolveKey(ctx as never, {
      method: ctx.request.method,
      path: ctx.path,
      request: ctx.request,
    })
    if (!key) return

    const rule = getConfig({ path: ctx.path, method: ctx.request.method })
    const scopedKey = rule.keyPrefix ? `${key}:${rule.keyPrefix}` : key
    const result = await store.algorithmHit({
      key: scopedKey,
      limit: rule.limit,
      window: rule.windowMs,
      cost: 1,
      algorithm: "gcra",
      now: Date.now(),
    })

    ctx.set.headers["x-ratelimit-limit"] = String(result.limit)
    ctx.set.headers["x-ratelimit-remaining"] = String(Math.max(0, result.remaining))
    ctx.set.headers["x-ratelimit-reset"] = String(Math.ceil(result.resetAt / MS_PER_SECOND))

    if (result.blocked) {
      ctx.set.headers["retry-after"] = String(Math.ceil(result.retryAfter / MS_PER_SECOND))
      return ctx.status(HTTP_TOO_MANY_REQUESTS, "Too Many Requests")
    }
  })
}
