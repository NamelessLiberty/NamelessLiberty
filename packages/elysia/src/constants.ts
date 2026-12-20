export const DEFAULT_RATE_LIMIT = 200
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000
export const MIN_RATE_LIMIT = 1
export const MIN_RATE_LIMIT_WINDOW_MS = 1000

export const HTTP_OK = 200
export const HTTP_TOO_MANY_REQUESTS = 429
export const STATUS_GROUP_DIVISOR = 100
export const MS_PER_SECOND = 1000
export const RESPONSE_TIME_DECIMALS = 2

export const STATUS_COLORS: Record<number, string> = {
  2: "\x1b[32m",
  3: "\x1b[36m",
  4: "\x1b[33m",
  5: "\x1b[31m",
}
