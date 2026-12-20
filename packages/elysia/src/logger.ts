import { elysiaLogger } from "@logtape/elysia"
import { HTTP_OK, RESPONSE_TIME_DECIMALS, STATUS_COLORS, STATUS_GROUP_DIVISOR } from "./constants"

export function httpLogger(category: string[]) {
  return elysiaLogger({
    category,
    format: (ctx, responseTime) => {
      const status = Number(ctx.set.status ?? HTTP_OK)
      const color = STATUS_COLORS[Math.floor(status / STATUS_GROUP_DIVISOR)] ?? "\x1b[0m"
      return `${ctx.request.method} ${ctx.path} ${color}${status}\x1b[0m - ${responseTime.toFixed(RESPONSE_TIME_DECIMALS)}ms`
    },
  })
}
