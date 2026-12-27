import { RedisClient } from "bun"
import { inAotBuild } from "elysia"
import type { Logger } from "@logtape/logtape"

const REDIS_POOL_KEY = Symbol.for("namelessliberty.redis.clients")

function getRedisPool(): Map<string, RedisClient> {
    const g = globalThis as Record<PropertyKey, unknown>
    let pool = g[REDIS_POOL_KEY] as Map<string, RedisClient> | undefined
    if (!pool) {
        pool = new Map()
        g[REDIS_POOL_KEY] = pool
    }
    return pool
}

export function createRedis(options?: { url?: string; logger?: Logger }): RedisClient {
    if (inAotBuild()) {
        return null as unknown as RedisClient
    }

    const poolKey = options?.url ?? "__default__"
    const pool = getRedisPool()
    const existing = pool.get(poolKey)
    if (existing) {
        return existing
    }

    const client = new RedisClient(options?.url)
    const redisLogger = options?.logger?.getChild("redis")

    if (redisLogger) {
        client.onconnect = () => {
            redisLogger.info("Redis connected")
        }
        client.onclose = (error) => {
            if (error) {
                redisLogger.error("Redis connection closed: {error}", { error })
            } else {
                redisLogger.info("Redis connection closed")
            }
        }
    }

    pool.set(poolKey, client)
    return client
}
