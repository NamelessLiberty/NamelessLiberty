import { createHash, timingSafeEqual } from "node:crypto"
import { Elysia } from "elysia"
import { hmac, ip, MemoryRateLimitStore } from "elysia-nazli"
import { HTTP_TOO_MANY_REQUESTS, MS_PER_SECOND } from "../constants"
import type { RateLimitConfig } from "../utils/rateLimitConfig"

function matchesSecret(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false
  const a = createHash("sha256").update(provided, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

interface RateLimitContext {
  path: string
  request: Request
  set: { headers: Record<string, string | number | string[] | undefined> }
  status: (code: number, body: string) => unknown
}

function createRateLimitEvaluator(secret: string, internalSecret?: string) {
  const store = new MemoryRateLimitStore()
  const resolveKey = hmac("rl", ip(), { secret })

  return async (ctx: RateLimitContext, rule: RateLimitRuleConfig) => {
    const providedSecret = ctx.request.headers.get("x-service-secret")
    if (matchesSecret(providedSecret, internalSecret)) return

    const key = await resolveKey(ctx as never, {
      method: ctx.request.method,
      path: ctx.path,
      request: ctx.request,
    })
    if (!key) return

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
  }
}

export function dynamicRateLimitPlugin({ secret, internalSecret, getConfig }: DynamicRateLimitOptions) {
  const evaluate = createRateLimitEvaluator(secret, internalSecret)

  return new Elysia({ name: "dynamic-rate-limit" }).onBeforeHandle("global", async (ctx) => {
    const rule = getConfig({ path: ctx.path, method: ctx.request.method })
    return evaluate(ctx, rule)
  })
}

/** Global rate limit plugin using a static rule (window in seconds). */
export function rateLimitPlugin({ secret, internalSecret, limit, window, keyPrefix = "global" }: RateLimitPluginOptions) {
  const evaluate = createRateLimitEvaluator(secret, internalSecret)
  const rule: RateLimitRuleConfig = {
    limit,
    windowMs: window * MS_PER_SECOND,
    keyPrefix,
  }

  return new Elysia({ name: "rate-limit" }).onBeforeHandle("global", async (ctx) => evaluate(ctx, rule))
}

/** Route-level rate limit macro plugin (`rateLimit: RateLimitConfig`). */
export function rateLimitMacroPlugin({ secret, internalSecret }: RateLimitMacroOptions) {
  const evaluate = createRateLimitEvaluator(secret, internalSecret)

  return new Elysia({ name: "rate-limit-macro" }).macro({
    rateLimit(config: RateLimitConfig & { keyPrefix?: string }) {
      return {
        beforeHandle(ctx: RateLimitContext) {
          return evaluate(ctx, {
            limit: config.limit,
            windowMs: config.window * MS_PER_SECOND,
            keyPrefix: config.keyPrefix ?? `${ctx.request.method}:${ctx.path}`,
          })
        },
      }
    },
  })
}


export const routeRateLimitPlugin = rateLimitMacroPlugin({
  secret: Bun.env.RATE_LIMIT_SECRET!,
  internalSecret: Bun.env.INTERNAL_SERVICE_SECRET!,
})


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

export interface RateLimitPluginOptions extends RateLimitConfig {
  secret: string
  internalSecret?: string
  keyPrefix?: string
}

export interface RateLimitMacroOptions {
  secret: string
  internalSecret?: string
}