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
