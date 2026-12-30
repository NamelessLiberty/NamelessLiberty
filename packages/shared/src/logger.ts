import { AsyncLocalStorage } from "node:async_hooks"
import { configure, getAnsiColorFormatter, getConsoleSink, getLogger, type Logger } from "@logtape/logtape"
import { getOpenTelemetrySink } from "@logtape/otel"
import { inAotBuild, StatusMap } from "elysia"

const methodColors: Record<string, string> = {
    GET: "\x1b[36m",
    POST: "\x1b[32m",
    PUT: "\x1b[33m",
    PATCH: "\x1b[33m",
    DELETE: "\x1b[31m",
}

const statusColors: Record<number, string> = {
    200: "\x1b[32m",
    300: "\x1b[36m",
    400: "\x1b[33m",
    500: "\x1b[31m",
}

function colorStatus(status: number): string {
    const color = statusColors[Math.trunc(status / 100) * 100] ?? "\x1b[37m"
    return `${color}${status}\x1b[0m`
}

function resolveStatus(ctx: {
    responseValue?: unknown
    response?: unknown
    set: { status?: number | string }
}): number {
    const rv = ctx.responseValue !== undefined ? ctx.responseValue : ctx.response
    if (rv instanceof Response) return rv.status
    if (rv && typeof rv === "object") {
        const statusProp = (rv as { status?: unknown }).status
        if (typeof statusProp === "number") return statusProp
        if (typeof statusProp === "string" && statusProp in StatusMap) {
            return StatusMap[statusProp as keyof typeof StatusMap]
        }
        const codeProp = (rv as { code?: unknown }).code
        if (typeof codeProp === "number") return codeProp
        if (typeof codeProp === "string" && codeProp in StatusMap) {
            return StatusMap[codeProp as keyof typeof StatusMap]
        }
    }
    if (typeof ctx.set.status === "number") return ctx.set.status
    if (typeof ctx.set.status === "string" && ctx.set.status in StatusMap) {
        return StatusMap[ctx.set.status as keyof typeof StatusMap]
    }
    return 200
}

const SILENCED_LOG_PATHS = new Set([
    "/health",
    "/healthz",
    "/livez",
    "/ready",
    "/readyz",
    "/startupz",
    "/_discovery/gossip",
    "/_discovery/events",
])

function stripTrailingSlashes(path: string): string {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    return end === path.length ? path : path.slice(0, end)
}

export function shouldSkipHttpLog(ctx: { path: string }): boolean {
    return SILENCED_LOG_PATHS.has(stripTrailingSlashes(ctx.path))
}

export function formatHttpLog(
    ctx: {
        request: { method: string }
        path: string
        responseValue?: unknown
        response?: unknown
        set: { status?: number | string }
    },
    responseTime: number,
): string {
    const method = ctx.request.method
    const methodColor = methodColors[method] ?? "\x1b[37m"
    const status = resolveStatus(ctx)
    return `${methodColor}${method}\x1b[0m ${ctx.path} ${colorStatus(status)} \x1b[2m${responseTime.toFixed(2)} ms\x1b[0m`
}

export async function createLogger(name: string): Promise<Logger> {
    if (!inAotBuild()) {
        await configure({
            sinks: {
                console: getConsoleSink({ formatter: getAnsiColorFormatter() }),
                otel: getOpenTelemetrySink(),
            },
            contextLocalStorage: new AsyncLocalStorage(),
            loggers: [
                { category: [name], sinks: ["console", "otel"], lowestLevel: "info" },
                { category: ["elysia"], sinks: ["console", "otel"], lowestLevel: "info" },
                { category: ["logtape", "meta"], sinks: ["console"], lowestLevel: "warning" },
            ],
        })
    }

    return getLogger([name])
}
