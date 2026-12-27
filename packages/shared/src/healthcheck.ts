import { Elysia, t } from "elysia"

export type HealthCheckFn = () => Promise<boolean> | boolean

export interface HealthcheckOptions {
    service: string
    checks?: Record<string, HealthCheckFn>
    timeoutMs?: number
}

const LivenessResponse = t.Object({
    ok: t.Boolean(),
    service: t.String(),
    uptime: t.Number(),
})

const ReadinessResponse = t.Object({
    ok: t.Boolean(),
    service: t.String(),
    checks: t.Record(t.String(), t.Boolean()),
})

async function runCheckWithTimeout(fn: HealthCheckFn, timeoutMs: number): Promise<boolean> {
    try {
        const result = await Promise.race([
            Promise.resolve(fn()),
            new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs)),
        ])
        return Boolean(result)
    } catch {
        return false
    }
}

export function healthcheckPlugin({ service, checks = {}, timeoutMs = 2000 }: HealthcheckOptions) {
    const checkEntries = Object.entries(checks)

    async function evaluateReadiness() {
        const results = await Promise.all(
            checkEntries.map(async ([name, fn]) => [name, await runCheckWithTimeout(fn, timeoutMs)] as const),
        )
        const checkMap = Object.fromEntries(results)
        const ok = results.every(([, passed]) => passed)
        return { ok, service, checks: checkMap }
    }

    const livenessHandler = () => ({
        ok: true,
        service,
        uptime: process.uptime(),
    })

    const readinessHandler = async ({ set }: { set: { status?: number | string } }) => {
        const body = await evaluateReadiness()
        if (!body.ok) {
            set.status = 503
        }
        return body
    }

    const livenessSchema = {
        response: LivenessResponse,
        detail: {
            summary: "Service liveness probe",
            tags: ["System"],
        },
    }

    const readinessSchema = {
        response: {
            200: ReadinessResponse,
            503: ReadinessResponse,
        },
        detail: {
            summary: "Service readiness probe",
            tags: ["System"],
        },
    }

    return new Elysia({ name: "healthcheck", seed: service })
        .get("/health", livenessSchema, livenessHandler)
        .get("/healthz", livenessSchema, livenessHandler)
        .get("/livez", livenessSchema, livenessHandler)
        .get("/ready", readinessSchema, readinessHandler)
        .get("/readyz", readinessSchema, readinessHandler)
        .get("/startupz", readinessSchema, readinessHandler)
}
