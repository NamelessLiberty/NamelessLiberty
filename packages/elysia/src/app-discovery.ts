import { createHash, timingSafeEqual } from "node:crypto"
import { Elysia } from "elysia"

export interface AppDiscoveryMetadata {
  id: string
  name: string
  description?: string
  version?: string
  gradient?: string
  logo?: string
  url: string
  elysiaUrl?: string
}

export interface AppDiscoveryPluginOptions {
  app: AppDiscoveryMetadata
  eleuthiaUrl: string
  serviceSecret: string
  intervalMs?: number
  /**
   * When true, forwards sanitized client `x-forwarded-for` to proxied targets.
   * Defaults to false to avoid forwarding spoofable client IP headers.
   */
  trustProxyHeaders?: boolean
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const HTTP_BAD_REQUEST = 400
const HTTP_NOT_FOUND = 404
const HTTP_BAD_GATEWAY = 502

function matchesSecret(provided: string | null, expected: string | undefined): boolean {
  if (!provided || !expected) return false
  const a = createHash("sha256").update(provided, "utf8").digest()
  const b = createHash("sha256").update(expected, "utf8").digest()
  return timingSafeEqual(a, b)
}

const BLOCKED_METADATA_HOSTS = new Set(["169.254.169.254", "metadata.google.internal", "metadata.internal"])

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (BLOCKED_METADATA_HOSTS.has(host)) return true
  if (host.startsWith("169.254.") || host.startsWith("::ffff:169.254.") || host.startsWith("fe80:")) return true
  return false
}

function validateHttpBaseUrl(raw: string): URL | null {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null
    if (parsed.username || parsed.password) return null
    if (isBlockedHost(parsed.hostname)) return null
    return parsed
  } catch {
    return null
  }
}

function isSafeProxyPath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) return false
  if (/[\r\n\0\\]/.test(path)) return false
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return false
  }
  if (decoded.startsWith("//") || /[\r\n\0\\]/.test(decoded)) return false
  return !decoded.split("/").some((segment) => segment === "..")
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n\0]/g, "").trim()
}

function sanitizeDiscoveredApp(entry: AppDiscoveryMetadata): AppDiscoveryMetadata | null {
  if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return null
  if (entry.elysiaUrl !== undefined && !validateHttpBaseUrl(entry.elysiaUrl)) {
    return { ...entry, elysiaUrl: undefined }
  }
  return entry
}

function stripInternalMetadata(entry: AppDiscoveryMetadata): Omit<AppDiscoveryMetadata, "elysiaUrl"> {
  const { elysiaUrl: _elysiaUrl, ...publicEntry } = entry
  return publicEntry
}

export function resolveElysiaUrl(appUrl: string, elysiaPort: number): string {
  try {
    const parsed = new URL(appUrl)
    return `http://${parsed.hostname}:${elysiaPort}`
  } catch {
    return `http://127.0.0.1:${elysiaPort}`
  }
}

async function proxyToTarget(
  sourceAppId: string,
  targetBase: string,
  allowedOrigins: ReadonlySet<string>,
  path: string,
  request: Request,
  method: string,
  parsedBody: unknown,
  trustProxyHeaders: boolean,
): Promise<Response> {
  const baseUrl = validateHttpBaseUrl(targetBase)
  if (!baseUrl || !allowedOrigins.has(baseUrl.origin)) {
    return Response.json({ error: "Invalid upstream target" }, { status: HTTP_BAD_GATEWAY })
  }
  if (!isSafeProxyPath(path)) {
    return Response.json({ error: "Invalid proxy path" }, { status: HTTP_BAD_REQUEST })
  }

  const reqUrl = new URL(request.url)
  const basePath = baseUrl.pathname === "/" ? "" : baseUrl.pathname.replace(/\/$/, "")
  let resolved: URL
  try {
    resolved = new URL(`${basePath}${path}${reqUrl.search}`, baseUrl.origin)
  } catch {
    return Response.json({ error: "Invalid proxy target" }, { status: HTTP_BAD_REQUEST })
  }
  if (
    resolved.origin !== baseUrl.origin ||
    !allowedOrigins.has(resolved.origin) ||
    (basePath && !resolved.pathname.startsWith(`${basePath}/`) && resolved.pathname !== basePath)
  ) {
    return Response.json({ error: "Invalid proxy target" }, { status: HTTP_BAD_REQUEST })
  }

  const headers = new Headers()
  const allowedHeaderKeys = trustProxyHeaders ? (["cookie", "authorization", "x-api-key", "apikey", "user-agent", "x-forwarded-for"] as const) : (["cookie", "authorization", "x-api-key", "apikey", "user-agent"] as const)
  for (const key of allowedHeaderKeys) {
    const raw = request.headers.get(key)
    if (!raw) continue
    const val = sanitizeHeaderValue(raw)
    if (val) headers.set(key, val)
  }

  const targetUrl = new URL(`${resolved.pathname}${resolved.search}`, baseUrl.origin).toString()
  const hasBody = method !== "GET" && method !== "HEAD" && parsedBody !== undefined

  let body: BodyInit | undefined
  if (hasBody) {
    const reqContentType = request.headers.get("content-type") ?? ""
    if (reqContentType.includes("multipart/form-data") && typeof parsedBody === "object" && parsedBody !== null) {
      const formData = new FormData()
      for (const [k, v] of Object.entries(parsedBody as Record<string, unknown>)) {
        if (v instanceof Blob) formData.append(k, v)
        else if (v !== undefined && v !== null) formData.append(k, String(v))
      }
      body = formData
    } else if (typeof parsedBody === "string") {
      headers.set("content-type", reqContentType || "text/plain")
      body = parsedBody
    } else {
      headers.set("content-type", "application/json")
      body = JSON.stringify(parsedBody)
    }
  }

  try {
    const hasCookie = headers.has("cookie")
    console.info(`[proxy:${sourceAppId}] -> ${method} ${targetUrl} (cookie=${hasCookie ? "yes" : "no"})`)
    const upstream = await fetch(targetUrl, { method, headers, body, redirect: "manual" })
    console.info(`[proxy:${sourceAppId}] <- ${method} ${targetUrl} ${upstream.status}`)
    const resHeaders = new Headers()
    for (const key of ["content-type", "cache-control"] as const) {
      const val = upstream.headers.get(key)
      if (val) resHeaders.set(key, val)
    }
    for (const sc of upstream.headers.getSetCookie()) {
      resHeaders.append("set-cookie", sc)
    }
    const contentType = upstream.headers.get("content-type") ?? ""
    if (contentType.includes("text/event-stream") && upstream.body) {
      return new Response(upstream.body, {
        status: upstream.status,
        headers: resHeaders,
      })
    }
    return new Response(await upstream.arrayBuffer(), {
      status: upstream.status,
      headers: resHeaders,
    })
  } catch (err) {
    console.error(`[proxy:${sourceAppId}] !! ${method} ${targetUrl} failed:`, err)
    return Response.json({ error: "Upstream service unreachable" }, { status: HTTP_BAD_GATEWAY })
  }
}

const WS_PING_INTERVAL_MS = 45_000
const WS_RECONNECT_BASE_MS = 2_000
const WS_RECONNECT_MAX_MS = 30_000
const WS_CLOSE_UNAUTHORIZED = 1008

export function appDiscoveryPlugin({ app, eleuthiaUrl, serviceSecret, intervalMs: _intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS, trustProxyHeaders = false }: AppDiscoveryPluginOptions) {
  const base = eleuthiaUrl.replace(/\/$/, "")
  const selfId = app.id.toLowerCase()
  const instanceId = crypto.randomUUID()
  const discoveredApps = new Map<string, AppDiscoveryMetadata>()

  const storeDiscoveredApps = (entries: AppDiscoveryMetadata[]): AppDiscoveryMetadata[] => {
    discoveredApps.clear()
    const valid: AppDiscoveryMetadata[] = []
    for (const entry of entries) {
      const sanitized = sanitizeDiscoveredApp(entry)
      if (!sanitized) continue
      discoveredApps.set(sanitized.id.toLowerCase(), sanitized)
      valid.push(sanitized)
    }
    return valid
  }

  const refreshDiscoveredApps = async (): Promise<AppDiscoveryMetadata[]> => {
    try {
      const res = await fetch(`${base}/eleuthia/apps`, {
        headers: { "x-service-secret": serviceSecret },
      })
      if (!res.ok) return []
      const data = (await res.json()) as { apps?: AppDiscoveryMetadata[] }
      const list = Array.isArray(data.apps) ? data.apps : []
      return storeDiscoveredApps(list)
    } catch {
      return []
    }
  }

  if (Bun.env.ELYSIA_BUILD !== "1") {
    const wsUrl = base.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + "/eleuthia/apps/ws"
    let attempt = 0
    let pingTimer: ReturnType<typeof setInterval> | null = null

    const connectDiscoveryWs = () => {
      try {
        const ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(wsUrl, { headers: { "x-service-secret": serviceSecret } })

        ws.addEventListener("open", () => {
          attempt = 0
          ws.send(JSON.stringify({ type: "register", instanceId, secret: serviceSecret, app }))
          if (pingTimer) clearInterval(pingTimer)
          pingTimer = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: "ping" }))
            }
          }, WS_PING_INTERVAL_MS)
        })

        ws.addEventListener("message", (event) => {
          try {
            const parsed = JSON.parse(String(event.data)) as { type?: string; apps?: AppDiscoveryMetadata[] }
            if (parsed.type === "apps" && Array.isArray(parsed.apps)) {
              storeDiscoveredApps(parsed.apps)
            }
          } catch {
            // Ignore malformed WS message
          }
        })

        ws.addEventListener("close", (ev) => {
          if (pingTimer) {
            clearInterval(pingTimer)
            pingTimer = null
          }
          if (ev.code === WS_CLOSE_UNAUTHORIZED) return
          const delayMs = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * Math.pow(2, attempt))
          attempt++
          setTimeout(connectDiscoveryWs, delayMs)
        })

        ws.addEventListener("error", () => {
          // Close event handles reconnect
        })
      } catch {
        const delayMs = Math.min(WS_RECONNECT_MAX_MS, WS_RECONNECT_BASE_MS * Math.pow(2, attempt))
        attempt++
        setTimeout(connectDiscoveryWs, delayMs)
      }
    }

    connectDiscoveryWs()
  }

  const handleWildcardProxy = async (targetApp: string, request: Request, body: unknown) => {
    const targetId = targetApp.toLowerCase()
    if (targetId === selfId) {
      return Response.json({ error: "Not Found" }, { status: HTTP_NOT_FOUND })
    }

    let target = discoveredApps.get(targetId)
    if (!target) {
      await refreshDiscoveredApps()
      target = discoveredApps.get(targetId)
    }

    const targetBase = target?.elysiaUrl?.replace(/\/$/, "") || (targetId === "eleuthia" ? base : null)
    if (!targetBase) {
      return Response.json({ error: `Unknown app '${targetApp}'` }, { status: HTTP_NOT_FOUND })
    }

    const allowedOrigins = new Set<string>()
    const eleuthiaParsed = validateHttpBaseUrl(base)
    if (eleuthiaParsed) allowedOrigins.add(eleuthiaParsed.origin)
    for (const entry of discoveredApps.values()) {
      if (!entry.elysiaUrl) continue
      const parsed = validateHttpBaseUrl(entry.elysiaUrl)
      if (parsed) allowedOrigins.add(parsed.origin)
    }

    return proxyToTarget(app.id, targetBase, allowedOrigins, new URL(request.url).pathname, request, request.method, body, trustProxyHeaders)
  }

  return new Elysia({ name: `app-discovery-${app.id}` })
    .get("/apps", async ({ request }) => {
      const apps = await refreshDiscoveredApps()
      if (matchesSecret(request.headers.get("x-service-secret"), serviceSecret)) {
        return { apps }
      }
      return { apps: apps.map(stripInternalMetadata) }
    })
    .all("/:targetApp", ({ params, request, body }) => handleWildcardProxy(params.targetApp, request, body))
    .all("/:targetApp/*", ({ params, request, body }) => handleWildcardProxy(params.targetApp, request, body))
}
