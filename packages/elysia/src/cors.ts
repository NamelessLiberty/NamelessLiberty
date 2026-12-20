import { cors } from "@elysia/cors"

export interface CorsPluginOptions {
  origin?: string | string[] | RegExp | boolean
}

export function corsPlugin(options?: CorsPluginOptions) {
  return cors({
    origin: options?.origin ?? true,
    credentials: true,
    methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "x-api-key", "apikey", "x-service-secret"],
    exposeHeaders: ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-reset", "retry-after"],
  })
}
