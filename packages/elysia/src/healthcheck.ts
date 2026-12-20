import { Elysia, t } from "elysia"

export function healthcheckPlugin(service: string) {
  return new Elysia({ name: "healthcheck", seed: service }).get(
    "/health",
    {
      response: t.Object({
        ok: t.Boolean(),
        service: t.String(),
      }),
      detail: {
        summary: "Service healthcheck",
        tags: ["System"],
      },
    },
    () => ({
      ok: true,
      service,
    })
  )
}
