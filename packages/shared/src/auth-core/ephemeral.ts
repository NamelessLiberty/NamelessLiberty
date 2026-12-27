import type { RedisClient } from "bun"

interface MemoryEntry {
    value: string
    expiresAt: number
}

const MAX_MEMORY_ENTRIES = 50_000

/**
 * Ephemeral key/value store with TTL and atomic consume (`getDel`).
 * Uses Bun's RedisClient when available, with an automatic bounded in-memory
 * TTL fallback for unit tests, AOT builds, or standalone Redis-less setups.
 */
export class EphemeralStore {
    private readonly redis: RedisClient | null
    private readonly prefix: string
    private readonly memory = new Map<string, MemoryEntry>()
    private lastSweep = 0

    constructor(redis?: RedisClient | null, prefix = "el:") {
        this.redis = redis ?? null
        this.prefix = prefix
    }

    private k(key: string): string {
        return `${this.prefix}${key}`
    }

    private sweep(now: number): void {
        if (now - this.lastSweep < 15_000 && this.memory.size < MAX_MEMORY_ENTRIES) return
        this.lastSweep = now
        for (const [k, entry] of this.memory) {
            if (entry.expiresAt <= now) this.memory.delete(k)
        }
        if (this.memory.size >= MAX_MEMORY_ENTRIES) {
            const toDelete = this.memory.size - MAX_MEMORY_ENTRIES + 1
            let i = 0
            for (const k of this.memory.keys()) {
                this.memory.delete(k)
                if (++i >= toDelete) break
            }
        }
    }

    async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
        const serialized = JSON.stringify(value)
        const fullKey = this.k(key)
        const safeTtl = Math.max(1, Math.floor(ttlSeconds))

        if (this.redis) {
            try {
                await this.redis.set(fullKey, serialized, "EX", safeTtl)
                return
            } catch {
                // Fallback to local memory
            }
        }

        const now = Date.now()
        this.sweep(now)
        this.memory.set(fullKey, { value: serialized, expiresAt: now + safeTtl * 1000 })
    }

    async getJson<T>(key: string): Promise<T | null> {
        const fullKey = this.k(key)
        if (this.redis) {
            try {
                const raw = await this.redis.get(fullKey)
                return raw ? (JSON.parse(raw) as T) : null
            } catch {
                // Fallback to local memory
            }
        }

        const entry = this.memory.get(fullKey)
        if (!entry) return null
        if (entry.expiresAt <= Date.now()) {
            this.memory.delete(fullKey)
            return null
        }
        try {
            return JSON.parse(entry.value) as T
        } catch {
            return null
        }
    }

    async getDelJson<T>(key: string): Promise<T | null> {
        const fullKey = this.k(key)
        if (this.redis) {
            try {
                const raw = await this.redis.send("GETDEL", [fullKey])
                if (typeof raw === "string") {
                    return JSON.parse(raw) as T
                }
                return null
            } catch {
                // Some Redis servers < 6.2 lack GETDEL; fall back to GET+DEL
                try {
                    const raw = await this.redis.get(fullKey)
                    if (!raw) return null
                    await this.redis.del(fullKey)
                    return JSON.parse(raw) as T
                } catch {
                    // Fallback to local memory
                }
            }
        }

        const entry = this.memory.get(fullKey)
        if (!entry) return null
        this.memory.delete(fullKey)
        if (entry.expiresAt <= Date.now()) return null
        try {
            return JSON.parse(entry.value) as T
        } catch {
            return null
        }
    }

    async setIfNotExists(key: string, value: string, ttlSeconds: number): Promise<boolean> {
        const fullKey = this.k(key)
        const safeTtl = Math.max(1, Math.floor(ttlSeconds))
        if (this.redis) {
            try {
                const res = await this.redis.send("SET", [fullKey, value, "EX", String(safeTtl), "NX"])
                return res === "OK"
            } catch {
                // Fallback to local memory
            }
        }
        const now = Date.now()
        this.sweep(now)
        const existing = this.memory.get(fullKey)
        if (existing && existing.expiresAt > now) return false
        this.memory.set(fullKey, { value, expiresAt: now + safeTtl * 1000 })
        return true
    }

    async getString(key: string): Promise<string | null> {
        const fullKey = this.k(key)
        if (this.redis) {
            try {
                return await this.redis.get(fullKey)
            } catch {
                // Fallback to local memory
            }
        }
        const entry = this.memory.get(fullKey)
        if (!entry) return null
        if (entry.expiresAt <= Date.now()) {
            this.memory.delete(fullKey)
            return null
        }
        return entry.value
    }

    async setString(key: string, value: string, ttlSeconds: number): Promise<void> {
        const fullKey = this.k(key)
        const safeTtl = Math.max(1, Math.floor(ttlSeconds))
        if (this.redis) {
            try {
                await this.redis.set(fullKey, value, "EX", safeTtl)
                return
            } catch {
                // Fallback to local memory
            }
        }
        const now = Date.now()
        this.sweep(now)
        this.memory.set(fullKey, { value, expiresAt: now + safeTtl * 1000 })
    }

    async del(key: string): Promise<void> {
        const fullKey = this.k(key)
        this.memory.delete(fullKey)
        if (this.redis) {
            try {
                await this.redis.del(fullKey)
            } catch {
                // Ignore
            }
        }
    }
}
