import { Elysia } from "elysia"

export interface AppInfoPayload {
  name: string
  description: string
  gradient: string
  logo: string
}

export function infoPlugin(info: AppInfoPayload) {
  return new Elysia({ name: `app-info-${info.name.toLowerCase()}` }).get(
    "/info",
    {
      detail: { summary: "Get application metadata, logo, gradient, and description", tags: ["Info"] },
    },
    () => info
  )
}
