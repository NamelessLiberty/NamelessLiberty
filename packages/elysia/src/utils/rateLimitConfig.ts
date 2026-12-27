//readonly
import { parseEnvNumber } from "./env";

const registeredEnvs = new Map<string, number>()

export interface RateLimitConfig {
  limit: number
  window: number
}

export function resolveRateLimit(key: string, defaults: RateLimitConfig): RateLimitConfig {
  const upper = key.toUpperCase()
  const limitKey = `RATE_LIMIT_${upper}`
  const windowKey = `RATE_LIMIT_${upper}_WINDOW`

  registeredEnvs.set(limitKey, defaults.limit)
  registeredEnvs.set(windowKey, defaults.window)

  return {
    limit: parseEnvNumber(limitKey) ?? defaults.limit,
    window: parseEnvNumber(windowKey) ?? defaults.window,
  }
}

export async function writeRateLimitEnvList(outPath: string | URL) {
  const lines = Array.from(registeredEnvs.entries()).map(
    ([k, v]) => `${k}=${v}`
  )
  await Bun.write(outPath, lines.join("\n") + "\n")
}