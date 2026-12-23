import { elysiaLogger } from "@logtape/elysia"
import { HTTP_OK, RESPONSE_TIME_DECIMALS, STATUS_COLORS, STATUS_GROUP_DIVISOR } from "./constants"

const HTTP_ERROR_THRESHOLD = 400

export function httpLogger(category: string[]) {
  return elysiaLogger({
    category,
    skip: (ctx) => {
      const status = Number(ctx.set.status ?? HTTP_OK)
      if (status >= HTTP_ERROR_THRESHOLD) return false
      if (ctx.request.headers.get("upgrade")?.toLowerCase() === "websocket") return true
      if (ctx.path.endsWith("/ws")) return true
      return false
    },
    format: (ctx, responseTime) => {
      const status = Number(ctx.set.status ?? HTTP_OK)
      const color = STATUS_COLORS[Math.floor(status / STATUS_GROUP_DIVISOR)] ?? "\x1b[0m"
      return `${ctx.request.method} ${ctx.path} ${color}${status}\x1b[0m - ${responseTime.toFixed(RESPONSE_TIME_DECIMALS)}ms`
    },
  })
}
