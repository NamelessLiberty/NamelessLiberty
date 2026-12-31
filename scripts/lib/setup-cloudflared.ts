/**
 * ============================================================================
 * Cloudflare Tunnel Setup Script (scripts/lib/setup-cloudflared.ts)
 * ============================================================================
 * Creates/reuses a remotely-managed Cloudflare Tunnel via the Cloudflare API,
 * syncs ingress routes for all enabled apps in namelessliberty.json using
 * Docker service names (e.g. http://eleuthia:10000), removes routes & DNS
 * records for disabled apps, and writes TUNNEL_TOKEN to .env.cloudflared.
 *
 * Usage:
 *   bun scripts/lib/setup-cloudflared.ts [flags]
 *   bun run setup --target cloudflared
 *
 * Flags:
 *   --domain <domain>        Base domain (e.g. example.com)
 *   --dev                    Prefix hostnames with dev- (dev-appname.domain)
 *   --no-dev                 Use appname.domain without dev- prefix
 *   --tunnel-name <name>     Tunnel name (default: namelessliberty)
 *   --account-id <id>        Cloudflare Account ID
 *   --zone-id <id>           Cloudflare Zone ID
 *   --token <api-token>      Cloudflare API Token
 *   --dry-run                Print planned route/DNS changes without applying
 *   --help, -h               Show this help message
 * ============================================================================
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { askConfirm, askText, selectOne } from "./tui"

interface RootConfig {
  domain?: string
  apps?: Record<string, boolean | { enabled?: boolean; cwd?: string }>
}

interface AppConfig {
  next?: { enabled?: boolean; port?: number }
  elysia?: { enabled?: boolean; port?: number }
}

interface AppTarget {
  name: string
  dockerName: string
  enabled: boolean
  port: number | null
}

interface IngressRule {
  hostname?: string
  service: string
  path?: string
  originRequest?: Record<string, unknown>
}

interface CfApiResponse<T> {
  success: boolean
  errors?: Array<{ code: number; message: string }>
  result: T
}

interface CfAccount {
  id: string
  name: string
}

interface CfZone {
  id: string
  name: string
}

interface CfTunnel {
  id: string
  name: string
}

interface CfDnsRecord {
  id: string
  type: string
  name: string
  content: string
  proxied?: boolean
}

const ROOT_DIR = resolve(import.meta.dir, "../..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")
const CLOUDFLARED_ENV_PATH = resolve(ROOT_DIR, ".env.cloudflared")
const CF_API_BASE = "https://api.cloudflare.com/client/v4"

function printHelp() {
  console.log(`
Cloudflare Tunnel Setup Script (scripts/lib/setup-cloudflared.ts)

Usage:
  bun scripts/lib/setup-cloudflared.ts [flags]

Flags:
  --domain <domain>        Base domain (e.g. example.com)
  --dev                    Prefix hostnames with dev- (dev-appname.domain)
  --no-dev                 Use appname.domain without dev- prefix
  --tunnel-name <name>     Tunnel name (default: namelessliberty)
  --account-id <id>        Cloudflare Account ID
  --zone-id <id>           Cloudflare Zone ID
  --token <api-token>      Cloudflare API Token (or set CF_API_TOKEN)
  --dry-run                Print planned route/DNS changes without applying
  --help, -h               Show this help message
`)
}

function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    } else if (arg === "--dev") {
      flags.dev = true
    } else if (arg === "--no-dev") {
      flags.dev = false
    } else if (arg === "--dry-run") {
      flags.dryRun = true
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const eq = arg.indexOf("=")
      flags[arg.slice(2, eq)] = arg.slice(eq + 1)
    } else if (arg.startsWith("--") && argv[i + 1] && !argv[i + 1].startsWith("--")) {
      flags[arg.slice(2)] = argv[++i]
    }
  }
  return flags
}

function parseDotEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  const parsed: Record<string, string> = {}
  for (const rawLine of readFileSync(filePath, "utf-8").split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith("#")) continue
    const eqIdx = line.indexOf("=")
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    let val = line.slice(eqIdx + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    parsed[key] = val
  }
  return parsed
}

interface TunnelTokenPayload {
  a?: string // accountId
  t?: string // tunnelId
  s?: string // secret
}

function decodeTunnelToken(token?: string): TunnelTokenPayload | null {
  if (!token) return null
  try {
    const json = Buffer.from(token.trim(), "base64").toString("utf-8")
    const parsed = JSON.parse(json) as TunnelTokenPayload
    if (parsed.a && parsed.t) return parsed
  } catch {
    // Ignore malformed token
  }
  return null
}

function writeTunnelTokenEnv(filePath: string, tunnelToken: string) {
  const existingLines = existsSync(filePath) ? readFileSync(filePath, "utf-8").split(/\r?\n/) : []
  const filtered = existingLines.filter((line) => line.trim() !== "" && !line.trim().startsWith("TUNNEL_TOKEN="))
  filtered.push(`TUNNEL_TOKEN=${tunnelToken}`)
  writeFileSync(filePath, `${filtered.join("\n")}\n`, "utf-8")
}

async function cfRequest<T>(token: string, method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${CF_API_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })

  const data = (await res.json()) as CfApiResponse<T>
  if (!res.ok || !data.success) {
    const msg = data.errors?.map((e) => `[${e.code}] ${e.message}`).join("; ") || `HTTP ${res.status}`
    throw new Error(`Cloudflare API ${method} ${path} failed: ${msg}`)
  }
  return data.result
}

function loadAppTargets(): { rootConfig: RootConfig; apps: AppTarget[] } {
  if (!existsSync(CONFIG_PATH)) {
    throw new Error(`Missing ${CONFIG_PATH}`)
  }
  const rootConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
  const apps: AppTarget[] = []

  for (const [name, entry] of Object.entries(rootConfig.apps ?? {})) {
    const lower = name.toLowerCase()
    const cwd = typeof entry === "object" && entry?.cwd ? entry.cwd : name
    const appCfgPath = resolve(ROOT_DIR, cwd, `${lower}.json`)
    if (!existsSync(appCfgPath)) continue

    const appCfg = JSON.parse(readFileSync(appCfgPath, "utf-8")) as AppConfig
    const nextEnabled = appCfg.next?.enabled !== false && typeof appCfg.next?.port === "number"
    const elysiaEnabled = appCfg.elysia?.enabled !== false && typeof appCfg.elysia?.port === "number"
    if (!nextEnabled && !elysiaEnabled) continue

    const rootEnabled = typeof entry === "boolean" ? entry : entry?.enabled !== false
    const port = nextEnabled ? appCfg.next!.port! : appCfg.elysia!.port!

    apps.push({
      name,
      dockerName: lower,
      enabled: rootEnabled,
      port,
    })
  }

  return { rootConfig, apps }
}

async function resolveAccountId(token: string, provided?: string): Promise<string> {
  if (provided) return provided
  try {
    const accounts = await cfRequest<CfAccount[]>(token, "GET", "/accounts?per_page=50")
    if (accounts.length === 1) return accounts[0].id
    if (accounts.length > 1) {
      return await selectOne(
        "Select Cloudflare Account:",
        accounts.map((a) => ({ label: a.name, value: a.id, hint: a.id }))
      )
    }
  } catch {
    // Token may lack Account:Read; fall back to manual input.
  }
  const manual = await askText("Cloudflare Account ID")
  if (!manual) throw new Error("Cloudflare Account ID is required.")
  return manual
}

async function resolveZoneId(token: string, domain: string, provided?: string): Promise<string> {
  if (provided) return provided
  try {
    const labels = domain.split(".")
    for (let i = 0; i <= labels.length - 2; i++) {
      const candidate = labels.slice(i).join(".")
      const zones = await cfRequest<CfZone[]>(token, "GET", `/zones?name=${encodeURIComponent(candidate)}`)
      if (zones.length > 0) {
        return zones[0].id
      }
    }
  } catch {
    // Token may lack Zone:Read; fall back to manual input.
  }
  const manual = await askText(`Cloudflare Zone ID for ${domain}`)
  if (!manual) throw new Error("Cloudflare Zone ID is required.")
  return manual
}

async function findOrCreateTunnel(token: string, accountId: string, tunnelName: string): Promise<CfTunnel> {
  const existing = await cfRequest<CfTunnel[]>(
    token,
    "GET",
    `/accounts/${accountId}/cfd_tunnel?name=${encodeURIComponent(tunnelName)}&is_deleted=false`
  )
  if (existing.length > 0) {
    console.log(`Using existing tunnel "${tunnelName}" (${existing[0].id})`)
    return existing[0]
  }
  const created = await cfRequest<CfTunnel>(token, "POST", `/accounts/${accountId}/cfd_tunnel`, {
    name: tunnelName,
    config_src: "cloudflare",
  })
  console.log(`Created tunnel "${tunnelName}" (${created.id})`)
  return created
}

async function syncDnsRecord(
  token: string,
  zoneId: string,
  hostname: string,
  tunnelId: string,
  action: "upsert" | "delete"
) {
  const target = `${tunnelId}.cfargotunnel.com`
  const existing = await cfRequest<CfDnsRecord[]>(
    token,
    "GET",
    `/zones/${zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`
  )

  if (action === "delete") {
    for (const rec of existing) {
      if (rec.content === target) {
        await cfRequest(token, "DELETE", `/zones/${zoneId}/dns_records/${rec.id}`)
        console.log(`  - DNS deleted: ${hostname}`)
      }
    }
    return
  }

  if (existing.length === 0) {
    await cfRequest(token, "POST", `/zones/${zoneId}/dns_records`, {
      type: "CNAME",
      name: hostname,
      content: target,
      proxied: true,
      ttl: 1,
    })
    console.log(`  + DNS created: ${hostname} -> ${target}`)
  } else {
    const rec = existing[0]
    if (rec.content !== target || !rec.proxied) {
      await cfRequest(token, "PUT", `/zones/${zoneId}/dns_records/${rec.id}`, {
        type: "CNAME",
        name: hostname,
        content: target,
        proxied: true,
        ttl: 1,
      })
      console.log(`  ~ DNS updated: ${hostname} -> ${target}`)
    } else {
      console.log(`  = DNS unchanged: ${hostname}`)
    }
  }
}

async function main() {
  const flags = parseArgs(Bun.argv.slice(2))
  const dryRun = Boolean(flags.dryRun)

  const { rootConfig, apps } = loadAppTargets()
  const defaultDomain = rootConfig.domain && rootConfig.domain !== "localhost" ? rootConfig.domain : ""
  const rawDomain = typeof flags.domain === "string" ? flags.domain : await askText("Base domain (e.g. example.com)", defaultDomain)
  const baseDomain = rawDomain.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "").toLowerCase()
  if (!baseDomain || baseDomain === "localhost") {
    throw new Error("A valid public base domain (not localhost) is required.")
  }

  const useDev =
    typeof flags.dev === "boolean"
      ? flags.dev
      : await askConfirm("Prefix hostnames with 'dev-' (dev-appname.domain)?", false)

  const prefix = useDev ? "dev-" : ""
  const enabledApps = apps.filter((a) => a.enabled)
  const disabledApps = apps.filter((a) => !a.enabled)

  const hostnameFor = (app: AppTarget) => `${prefix}${app.dockerName}.${baseDomain}`
  const legacyDevHostnameFor = (app: AppTarget) => `dev.${app.dockerName}.${baseDomain}`

  console.log(`\nPlanned routes (${useDev ? "dev-appname.domain" : "appname.domain"}):`)
  for (const app of enabledApps) {
    console.log(`  + ${hostnameFor(app)} -> http://${app.dockerName}:${app.port}`)
  }
  for (const app of disabledApps) {
    console.log(`  - ${hostnameFor(app)} (disabled -> will remove if present)`)
  }

  if (dryRun) {
    console.log("\nDry run complete; no changes applied.")
    return
  }

  const envFromFile = parseDotEnv(CLOUDFLARED_ENV_PATH)
  const existingTokenPayload = decodeTunnelToken(Bun.env.TUNNEL_TOKEN ?? envFromFile.TUNNEL_TOKEN)

  const apiToken =
    (typeof flags.token === "string" ? flags.token : undefined) ??
    Bun.env.CF_API_TOKEN ??
    envFromFile.CF_API_TOKEN ??
    (await askText("Cloudflare API Token (Tunnel:Edit, DNS:Edit)"))
  if (!apiToken) throw new Error("Cloudflare API Token is required.")

  const accountId = await resolveAccountId(
    apiToken,
    (typeof flags["account-id"] === "string" ? flags["account-id"] : undefined) ??
      Bun.env.CF_ACCOUNT_ID ??
      envFromFile.CF_ACCOUNT_ID ??
      existingTokenPayload?.a
  )
  const zoneId = await resolveZoneId(
    apiToken,
    baseDomain,
    (typeof flags["zone-id"] === "string" ? flags["zone-id"] : undefined) ??
      Bun.env.CF_ZONE_ID ??
      envFromFile.CF_ZONE_ID
  )

  let tunnel: CfTunnel
  if (existingTokenPayload?.t && typeof flags["tunnel-name"] !== "string" && !Bun.env.CF_TUNNEL_NAME) {
    tunnel = { id: existingTokenPayload.t, name: existingTokenPayload.t }
    console.log(`Using tunnel from TUNNEL_TOKEN (${tunnel.id})`)
  } else {
    const tunnelName =
      (typeof flags["tunnel-name"] === "string" ? flags["tunnel-name"] : undefined) ??
      Bun.env.CF_TUNNEL_NAME ??
      (await askText("Tunnel name", "namelessliberty"))
    tunnel = await findOrCreateTunnel(apiToken, accountId, tunnelName)
  }

  const currentCfg = await cfRequest<{ config?: { ingress?: IngressRule[] } }>(
    apiToken,
    "GET",
    `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`
  )
  const existingIngress = currentCfg?.config?.ingress ?? []

  const managedHostnames = new Set(apps.map(hostnameFor))
  if (useDev) {
    for (const app of apps) managedHostnames.add(legacyDevHostnameFor(app))
  }
  const preservedIngress = existingIngress.filter((rule) => {
    if (!rule.hostname) return false // drop catch-all; re-added at the end
    return !managedHostnames.has(rule.hostname.toLowerCase())
  })

  const desiredIngress: IngressRule[] = [
    ...enabledApps.map((app) => ({
      hostname: hostnameFor(app),
      service: `http://${app.dockerName}:${app.port}`,
    })),
    ...preservedIngress,
    { service: "http_status:404" },
  ]

  await cfRequest(apiToken, "PUT", `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
    config: { ingress: desiredIngress },
  })
  console.log(`\nSynced ${enabledApps.length} ingress route(s) to tunnel "${tunnel.name}".`)

  console.log("\nSyncing DNS CNAME records:")
  for (const app of enabledApps) {
    await syncDnsRecord(apiToken, zoneId, hostnameFor(app), tunnel.id, "upsert")
  }
  for (const app of disabledApps) {
    await syncDnsRecord(apiToken, zoneId, hostnameFor(app), tunnel.id, "delete")
  }
  if (useDev) {
    for (const app of apps) {
      await syncDnsRecord(apiToken, zoneId, legacyDevHostnameFor(app), tunnel.id, "delete")
    }
  }

  const tunnelToken = await cfRequest<string>(apiToken, "GET", `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/token`)
  writeTunnelTokenEnv(CLOUDFLARED_ENV_PATH, tunnelToken)
  console.log(`\nWrote TUNNEL_TOKEN to ${CLOUDFLARED_ENV_PATH}`)
  console.log("Start the tunnel with: docker compose up -d cloudflared")
}

await main()
