import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { OpenApiSyncOptions, OpenApiSyncResult } from "./types.ts"

interface OpenApiDocument {
    openapi?: string
    paths?: Record<string, Record<string, OpenApiOperation>>
    components?: {
        schemas?: Record<string, JsonSchema>
    }
}

interface OpenApiOperation {
    parameters?: Array<{
        name: string
        in: "path" | "query" | "header" | "cookie"
        required?: boolean
        schema?: JsonSchema
    }>
    requestBody?: {
        required?: boolean
        content?: Record<string, { schema?: JsonSchema }>
    }
    responses?: Record<
        string,
        {
            content?: Record<string, { schema?: JsonSchema }>
        }
    >
}

interface JsonSchema {
    $ref?: string
    type?: string | string[]
    format?: string
    enum?: unknown[]
    const?: unknown
    properties?: Record<string, JsonSchema>
    required?: string[]
    additionalProperties?: boolean | JsonSchema
    items?: JsonSchema
    oneOf?: JsonSchema[]
    anyOf?: JsonSchema[]
    allOf?: JsonSchema[]
    nullable?: boolean
}

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "options", "head", "query"])

function toSafeIdentifier(raw: string): string {
    const cleaned = raw.replace(/[^a-zA-Z0-9_$]/g, "_")
    if (!cleaned) return "_Schema"
    return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned
}

function toPropertyKey(key: string): string {
    return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key)
}

function schemaToTs(schema: JsonSchema | undefined, namespaceName: string, depth = 0): string {
    if (!schema || depth > 12) return "unknown"

    if (schema.$ref) {
        const refName = schema.$ref.split("/").pop()
        if (refName) {
            return `${namespaceName}.${toSafeIdentifier(decodeURIComponent(refName))}`
        }
        return "unknown"
    }

    if (schema.const !== undefined) {
        return JSON.stringify(schema.const)
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0) {
        return schema.enum.map((v) => JSON.stringify(v)).join(" | ")
    }

    if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
        return schema.allOf.map((s) => schemaToTs(s, namespaceName, depth + 1)).join(" & ")
    }

    const unionSource = schema.oneOf ?? schema.anyOf
    if (Array.isArray(unionSource) && unionSource.length > 0) {
        const union = unionSource.map((s) => schemaToTs(s, namespaceName, depth + 1)).join(" | ")
        return schema.nullable ? `(${union}) | null` : union
    }

    if (Array.isArray(schema.type)) {
        const parts = schema.type.map((t) =>
            schemaToTs({ ...schema, type: t }, namespaceName, depth + 1),
        )
        return [...new Set(parts)].join(" | ")
    }

    let result: string
    switch (schema.type) {
        case "string":
            result = schema.format === "binary" ? "File" : "string"
            break
        case "number":
        case "integer":
            result = "number"
            break
        case "boolean":
            result = "boolean"
            break
        case "null":
            result = "null"
            break
        case "array": {
            const itemType = schemaToTs(schema.items, namespaceName, depth + 1)
            result = `Array<${itemType}>`
            break
        }
        case "object":
        default: {
            const hasProps = schema.properties && Object.keys(schema.properties).length > 0
            if (hasProps) {
                const required = new Set(schema.required ?? [])
                const fields = Object.entries(schema.properties!).map(([k, v]) => {
                    const opt = required.has(k) ? "" : "?"
                    return `${toPropertyKey(k)}${opt}: ${schemaToTs(v, namespaceName, depth + 1)}`
                })
                if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
                    fields.push(
                        `[key: string]: ${schemaToTs(schema.additionalProperties, namespaceName, depth + 1)}`,
                    )
                } else if (schema.additionalProperties === true) {
                    fields.push("[key: string]: unknown")
                }
                result = `{ ${fields.join("; ")} }`
            } else if (
                schema.additionalProperties &&
                typeof schema.additionalProperties === "object"
            ) {
                result = `Record<string, ${schemaToTs(schema.additionalProperties, namespaceName, depth + 1)}>`
            } else if (schema.type === "object" || schema.additionalProperties === true) {
                result = "Record<string, unknown>"
            } else {
                result = "unknown"
            }
            break
        }
    }

    if (schema.nullable && result !== "null" && result !== "unknown") {
        return `${result} | null`
    }
    return result
}

interface RouteNode {
    [segment: string]: RouteNode | RouteLeaf
}

interface RouteLeaf {
    __leaf: true
    body: string
    headers: string
    params: string
    query: string
    responses: Record<number, string>
}

function isRouteLeaf(value: RouteNode | RouteLeaf): value is RouteLeaf {
    return "__leaf" in value && value.__leaf === true
}

function renderRouteNode(node: RouteNode, indent = "            "): string {
    const entries = Object.entries(node).sort(([a], [b]) => a.localeCompare(b))
    if (entries.length === 0) return "{}"
    const lines: string[] = ["{"]
    for (const [key, value] of entries) {
        if (isRouteLeaf(value)) {
            const respEntries = Object.entries(value.responses)
                .sort(([a], [b]) => Number(a) - Number(b))
                .map(([code, type]) => `${code}: ${type}`)
            const respType = respEntries.length > 0 ? `{ ${respEntries.join("; ")} }` : "{ 200: unknown }"
            lines.push(`${indent}    ${toPropertyKey(key)}: {`)
            lines.push(`${indent}        body: ${value.body};`)
            lines.push(`${indent}        headers: ${value.headers};`)
            lines.push(`${indent}        params: ${value.params};`)
            lines.push(`${indent}        query: ${value.query};`)
            lines.push(`${indent}        response: ${respType};`)
            lines.push(`${indent}    };`)
        } else {
            lines.push(
                `${indent}    ${toPropertyKey(key)}: ${renderRouteNode(value, `${indent}    `)};`,
            )
        }
    }
    lines.push(`${indent}}`)
    return lines.join("\n")
}

function pickJsonSchema(content?: Record<string, { schema?: JsonSchema }>): JsonSchema | undefined {
    if (!content) return undefined
    return (
        content["application/json"]?.schema ??
        content["multipart/form-data"]?.schema ??
        content["application/x-www-form-urlencoded"]?.schema ??
        content["text/plain"]?.schema ??
        Object.values(content)[0]?.schema
    )
}

function generateAppBlock(appId: string, doc: OpenApiDocument): {
    schemaNamespace: string
    routeEntry: string
} {
    const nsName = `__NL_${toSafeIdentifier(appId)}_Schemas`
    const schemas = doc.components?.schemas ?? {}
    const nsLines: string[] = []
    if (Object.keys(schemas).length > 0) {
        nsLines.push(`declare namespace ${nsName} {`)
        for (const [name, schema] of Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b))) {
            nsLines.push(`    export type ${toSafeIdentifier(name)} = ${schemaToTs(schema, nsName)};`)
        }
        nsLines.push("}")
    }

    const root: RouteNode = {}
    const paths = doc.paths ?? {}
    for (const [rawPath, pathItem] of Object.entries(paths)) {
        if (!pathItem || rawPath.startsWith("/_discovery")) continue

        const segments = rawPath
            .split("/")
            .filter(Boolean)
            .map((seg) => {
                if (seg.startsWith("{") && seg.endsWith("}")) {
                    return `:${seg.slice(1, -1)}`
                }
                return seg
            })

        let cursor: RouteNode = root
        for (const seg of segments) {
            const existing = cursor[seg]
            if (!existing || isRouteLeaf(existing)) {
                cursor[seg] = {}
            }
            cursor = cursor[seg] as RouteNode
        }

        for (const [methodRaw, op] of Object.entries(pathItem)) {
            const method = methodRaw.toLowerCase()
            if (!HTTP_VERBS.has(method) || !op) continue

            const pathParams: string[] = []
            const queryParams: string[] = []
            const headerParams: string[] = []

            for (const param of op.parameters ?? []) {
                const tsType = schemaToTs(param.schema, nsName)
                const opt = param.required ? "" : "?"
                const prop = `${toPropertyKey(param.name)}${opt}: ${tsType}`
                if (param.in === "path") pathParams.push(`${toPropertyKey(param.name)}: ${tsType}`)
                else if (param.in === "query") queryParams.push(prop)
                else if (param.in === "header") headerParams.push(prop)
            }

            const bodySchema = pickJsonSchema(op.requestBody?.content)
            const bodyType = bodySchema ? schemaToTs(bodySchema, nsName) : "unknown"
            const responses: Record<number, string> = {}

            for (const [codeStr, resObj] of Object.entries(op.responses ?? {})) {
                const code = Number(codeStr)
                if (!Number.isInteger(code)) continue
                const resSchema = pickJsonSchema(resObj?.content)
                responses[code] = resSchema ? schemaToTs(resSchema, nsName) : "unknown"
            }

            cursor[method] = {
                __leaf: true,
                body: bodyType,
                headers: headerParams.length > 0 ? `{ ${headerParams.join("; ")} }` : "unknown",
                params: pathParams.length > 0 ? `{ ${pathParams.join("; ")} }` : "{}",
                query: queryParams.length > 0 ? `{ ${queryParams.join("; ")} }` : "unknown",
                responses,
            }
        }
    }

    const schemaNamespace = nsLines.length > 0 ? nsLines.join("\n") : ""
    const routeEntry = `        ${toPropertyKey(appId)}: ${renderRouteNode(root, "        ")};`
    return { schemaNamespace, routeEntry }
}

const SCHEMAS_START = (appId: string) => `// @nl-schemas-start:${appId}`
const SCHEMAS_END = (appId: string) => `// @nl-schemas-end:${appId}`
const APP_START = (appId: string) => `// @nl-app-start:${appId}`
const APP_END = (appId: string) => `// @nl-app-end:${appId}`

function parseExistingBlocks(content: string): {
    schemas: Map<string, string>
    apps: Map<string, string>
} {
    const schemas = new Map<string, string>()
    const apps = new Map<string, string>()

    const schemaRegex = /^[ \t]*\/\/ @nl-schemas-start:([^\r\n]+)\r?\n([\s\S]*?)\r?\n[ \t]*\/\/ @nl-schemas-end:\1/gm
    for (const match of content.matchAll(schemaRegex)) {
        const id = match[1]?.trim()
        const body = match[2]
        if (id && body !== undefined) schemas.set(id, body)
    }

    const appRegex = /^[ \t]*\/\/ @nl-app-start:([^\r\n]+)\r?\n([\s\S]*?)\r?\n[ \t]*\/\/ @nl-app-end:\1/gm
    for (const match of content.matchAll(appRegex)) {
        const id = match[1]?.trim()
        const body = match[2]
        if (id && body !== undefined) apps.set(id, body)
    }

    return { schemas, apps }
}

function assembleDeclarationFile(
    schemas: Map<string, string>,
    apps: Map<string, string>,
): string {
    const lines: string[] = [
        "/* eslint-disable */",
        "// Auto-generated by @namelessliberty/shared/discovery OpenAPI sync.",
        "// Re-run `bun run discovery:types` to refresh from live peer /openapi/json endpoints.",
        "",
    ]

    const sortedSchemaIds = [...schemas.keys()].sort((a, b) => a.localeCompare(b))
    for (const id of sortedSchemaIds) {
        const body = schemas.get(id)
        if (!body?.trim()) continue
        lines.push(SCHEMAS_START(id))
        lines.push(body)
        lines.push(SCHEMAS_END(id))
        lines.push("")
    }

    lines.push('declare module "@namelessliberty/shared/discovery" {')
    lines.push("    interface DiscoveredAppRoutes {")

    const sortedAppIds = [...apps.keys()].sort((a, b) => a.localeCompare(b))
    for (const id of sortedAppIds) {
        const body = apps.get(id)
        if (!body?.trim()) continue
        lines.push(`        ${APP_START(id)}`)
        lines.push(body)
        lines.push(`        ${APP_END(id)}`)
    }

    lines.push("    }")
    lines.push("}")
    lines.push("")
    lines.push("export {}")
    lines.push("")

    return lines.join("\n")
}

export async function generateDiscoveryTypes(
    targets: Array<{ appId: string; openApiUrl: string; headers?: Record<string, string> }>,
    options: Pick<OpenApiSyncOptions, "outputPath" | "timeoutMs"> & {
        outputPath: string
    },
): Promise<OpenApiSyncResult> {
    const outputPath = options.outputPath
    const timeoutMs = options.timeoutMs ?? 5_000
    const existingContent = existsSync(outputPath) ? await readFile(outputPath, "utf8") : ""
    const { schemas, apps } = parseExistingBlocks(existingContent)

    const syncedApps: string[] = []
    const skippedApps: string[] = []
    const failedApps: Record<string, string> = {}

    for (const target of targets) {
        const appId = target.appId.trim().toLowerCase()
        if (!appId) continue
        try {
            const res = await fetch(target.openApiUrl, {
                headers: target.headers,
                signal: AbortSignal.timeout(timeoutMs),
            })
            if (!res.ok) {
                failedApps[appId] = `HTTP ${res.status}`
                continue
            }
            const doc = (await res.json()) as OpenApiDocument
            if (!doc || typeof doc !== "object" || !doc.paths) {
                skippedApps.push(appId)
                continue
            }
            const block = generateAppBlock(appId, doc)
            if (block.schemaNamespace) {
                schemas.set(appId, block.schemaNamespace)
            } else {
                schemas.delete(appId)
            }
            apps.set(appId, block.routeEntry)
            syncedApps.push(appId)
        } catch (err) {
            failedApps[appId] = err instanceof Error ? err.message : String(err)
        }
    }

    const nextContent = assembleDeclarationFile(schemas, apps)
    const changed = nextContent !== existingContent

    if (changed) {
        await mkdir(dirname(outputPath), { recursive: true })
        await writeFile(outputPath, nextContent, "utf8")
    }

    return {
        outputPath,
        syncedApps,
        skippedApps,
        failedApps,
        changed,
    }
}

export interface RunDiscoveryTypesSyncCliOptions {
    appId: string
    defaultPort: number
    outputPath: string
    argv?: readonly string[]
}

/**
 * Shared CLI runner for `bun run discovery:types` scripts across apps.
 */
export async function runDiscoveryTypesSyncCli(
    options: RunDiscoveryTypesSyncCliOptions,
): Promise<void> {
    const { applySignedPeerHeaders } = await import("./auth.ts")
    const { normalizeAppId, parseDevPortRange, parseSeedsList, resolveInternalPodUrl } =
        await import("./network.ts")

    const args = options.argv ?? process.argv.slice(2)
    const explicitApps: Record<string, string> = {}
    for (let i = 0; i < args.length; i++) {
        if (args[i] === "--url" && args[i + 1]) {
            const pair = args[i + 1]!
            const eq = pair.indexOf("=")
            if (eq > 0) {
                const appId = normalizeAppId(pair.slice(0, eq))
                const url = pair.slice(eq + 1).trim()
                if (appId && url) explicitApps[appId] = url
            }
            i++
        }
    }

    let targets: Array<{ appId: string; openApiUrl: string; headers?: Record<string, string> }>
    if (Object.keys(explicitApps).length > 0) {
        targets = Object.entries(explicitApps).map(([appId, openApiUrl]) => ({
            appId,
            openApiUrl,
        }))
    } else {
        const secret = Bun.env.INTERNAL_SERVICE_SECRET?.trim() ?? ""
        if (!secret) {
            console.warn(
                "[discovery:types] INTERNAL_SERVICE_SECRET is not set; pass explicit --url appId=http://.../openapi/json flags.",
            )
            console.log(
                "[discovery:types] No peers found. Leaving existing discovery.gen.d.ts untouched.",
            )
            return
        }

        const selfPort = Number(Bun.env.ELYSIA_PORT ?? options.defaultPort)
        const selfUrl = resolveInternalPodUrl({
            explicitUrl: Bun.env.DISCOVERY_URL?.trim() || undefined,
            port: selfPort,
        })
        const candidates = new Set<string>(parseSeedsList(Bun.env.DISCOVERY_SEEDS))
        const range = parseDevPortRange(Bun.env.DISCOVERY_DEV_PORTS) ?? [11000, 11030]
        if (range) {
            for (let port = range[0]; port <= range[1]; port++) {
                candidates.add(`http://127.0.0.1:${port}`)
            }
        }

        const discovered = new Map<
            string,
            { appId: string; openApiUrl: string; headers?: Record<string, string> }
        >()
        const instanceId = crypto.randomUUID()

        await Promise.allSettled(
            [...candidates].map(async (baseUrl) => {
                if (baseUrl === selfUrl) return
                const path = "/_discovery/state"
                const headers = new Headers()
                applySignedPeerHeaders(headers, {
                    secret,
                    method: "GET",
                    pathAndQuery: path,
                    sourceApp: `${options.appId}-cli`,
                    sourceInstance: instanceId,
                    mode: "direct",
                    hop: 1,
                })
                const res = await fetch(`${baseUrl}${path}`, {
                    headers,
                    signal: AbortSignal.timeout(400),
                })
                if (!res.ok) return
                const data = (await res.json()) as {
                    self?: { appId: string; internalUrl: string; openApiSpecPath?: string }
                    pods?: Array<{ appId: string; internalUrl: string; openApiSpecPath?: string }>
                }
                const records = [
                    ...(data.self ? [data.self] : []),
                    ...(Array.isArray(data.pods) ? data.pods : []),
                ]
                for (const rec of records) {
                    if (!rec.appId || rec.appId === options.appId || discovered.has(rec.appId)) {
                        continue
                    }
                    const specPath = rec.openApiSpecPath ?? "/openapi/json"
                    const specHeaders = new Headers()
                    applySignedPeerHeaders(specHeaders, {
                        secret,
                        method: "GET",
                        pathAndQuery: specPath,
                        sourceApp: `${options.appId}-cli`,
                        sourceInstance: instanceId,
                        mode: "direct",
                        hop: 1,
                    })
                    const headerRecord: Record<string, string> = {}
                    specHeaders.forEach((v, k) => {
                        headerRecord[k] = v
                    })
                    discovered.set(rec.appId, {
                        appId: rec.appId,
                        openApiUrl: `${rec.internalUrl.replace(/\/+$/, "")}${specPath}`,
                        headers: headerRecord,
                    })
                }
            }),
        )

        targets = [...discovered.values()]
    }

    if (targets.length === 0) {
        console.log(
            "[discovery:types] No peers found. Leaving existing discovery.gen.d.ts untouched.",
        )
        return
    }

    const result = await generateDiscoveryTypes(targets, { outputPath: options.outputPath })
    console.log(
        JSON.stringify(
            {
                outputPath: result.outputPath,
                syncedApps: result.syncedApps,
                skippedApps: result.skippedApps,
                failedApps: result.failedApps,
                changed: result.changed,
            },
            null,
            2,
        ),
    )
}
