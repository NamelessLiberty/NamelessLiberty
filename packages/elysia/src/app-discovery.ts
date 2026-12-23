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
}

const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
const HTTP_NOT_FOUND = 404
const HTTP_BAD_GATEWAY = 502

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
  path: string,
  request: Request,
  method: string,
  parsedBody?: unknown
): Promise<Response> {
  const headers = new Headers()
  for (const key of ["cookie", "authorization", "x-api-key", "apikey", "user-agent", "x-forwarded-for"] as const) {
    const val = request.headers.get(key)
    if (val) headers.set(key, val)
  }

  const reqUrl = new URL(request.url)
  const targetUrl = `${targetBase}${path}${reqUrl.search}`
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
    const upstream = await fetch(targetUrl, { method, headers, body })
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

export function appDiscoveryPlugin({
  app,
  eleuthiaUrl,
  serviceSecret,
  intervalMs: _intervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
}: AppDiscoveryPluginOptions) {
  const base = eleuthiaUrl.replace(/\/$/, "")
  const selfId = app.id.toLowerCase()
  const instanceId = crypto.randomUUID()
  const discoveredApps = new Map<string, AppDiscoveryMetadata>()

  const refreshDiscoveredApps = async (): Promise<AppDiscoveryMetadata[]> => {
    try {
      const res = await fetch(`${base}/eleuthia/apps`, {
        headers: { "x-service-secret": serviceSecret },
      })
      if (!res.ok) return []
      const data = (await res.json()) as { apps?: AppDiscoveryMetadata[] }
      const list = Array.isArray(data.apps) ? data.apps : []
      discoveredApps.clear()
      for (const entry of list) {
        discoveredApps.set(entry.id.toLowerCase(), entry)
      }
      return list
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
        const ws = new (WebSocket as unknown as new (url: string, opts: { headers: Record<string, string> }) => WebSocket)(
          wsUrl,
          { headers: { "x-service-secret": serviceSecret } }
        )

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
              discoveredApps.clear()
              for (const entry of parsed.apps) {
                discoveredApps.set(entry.id.toLowerCase(), entry)
              }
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

    return proxyToTarget(app.id, targetBase, new URL(request.url).pathname, request, request.method, body)
  }

  return new Elysia({ name: `app-discovery-${app.id}` })
    .get("/apps", async () => {
      const apps = await refreshDiscoveredApps()
      return { apps }
    })
    .all("/:targetApp", ({ params, request, body }) => handleWildcardProxy(params.targetApp, request, body))
    .all("/:targetApp/*", ({ params, request, body }) => handleWildcardProxy(params.targetApp, request, body))
}
