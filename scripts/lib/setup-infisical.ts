import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"

type BunEnvMode = "development" | "production"
type HostMode = "docker" | "ip"

interface RootConfig {
  $schema?: string
  domain?: string
  infisical?: {
    env?: string
    projectId?: string
  }
  apps?: Record<string, boolean | { enabled: boolean }>
}

interface AppConfig {
  infisical?: {
    env?: string
    path?: string
    projectId?: string
  }
  next?: {
    port?: number
  }
  elysia?: {
    port?: number
  }
  [key: string]: unknown
}

const ROOT_DIR = resolve(import.meta.dir, "../..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")

function parseFlag(name: string): string | null {
  for (let i = 2; i < Bun.argv.length; i++) {
    const arg = Bun.argv[i]
    if (arg === `--${name}` && Bun.argv[i + 1]) {
      return Bun.argv[i + 1].trim()
    }
    if (arg.startsWith(`--${name}=`)) {
      return arg.slice(name.length + 3).trim()
    }
  }
  return null
}

function resolveInfisicalConfig(
  currentEnv?: string,
  currentProjectId?: string
): {
  infisicalEnv: string
  projectId: string
} {
  const envArg = parseFlag("env")
  const projectArg = parseFlag("project-id")

  const infisicalEnv = envArg ?? prompt("Infisical env:", currentEnv ?? "dev")?.trim() ?? currentEnv ?? ""
  const projectId = projectArg ?? prompt("Infisical projectId:", currentProjectId ?? "")?.trim() ?? currentProjectId ?? ""

  if (!infisicalEnv || !projectId) {
    console.error("Both infisical.env and infisical.projectId are required.")
    process.exit(1)
  }

  return { infisicalEnv, projectId }
}

function resolveBunEnv(): BunEnvMode {
  const fromArg = parseFlag("bun-env")
  if (fromArg === "development" || fromArg === "production") return fromArg

  const answer = prompt("Select BUN_ENV (development / production):", "development")?.trim()
  if (answer === "development" || answer === "production") {
    return answer
  }
  console.error('Invalid BUN_ENV. Choose "development" or "production".')
  process.exit(1)
}

function resolveHostTarget(): { hostMode: HostMode; customIp: string } {
  const modeArg = parseFlag("host-mode")
  let hostMode: HostMode
  if (modeArg === "docker" || modeArg === "ip") {
    hostMode = modeArg
  } else {
    const answer = prompt("Use Docker service names or IP for URLs? (docker / ip):", "docker")?.trim()
    if (answer !== "docker" && answer !== "ip") {
      console.error('Invalid host mode. Choose "docker" or "ip".')
      process.exit(1)
    }
    hostMode = answer
  }

  if (hostMode === "docker") {
    return { hostMode, customIp: "" }
  }

  const ipArg = parseFlag("host-ip")
  const customIp = ipArg ?? prompt("Enter IP / host for URLs:", "localhost")?.trim() ?? "localhost"
  return { hostMode, customIp: customIp || "localhost" }
}

function hasFlag(name: string): boolean {
  return Bun.argv.includes(`--${name}`)
}

function resolvePublicUrlMode(bunEnv: BunEnvMode, baseDomain: string): { usePublicDomain: boolean; devPrefix: boolean } {
  if (baseDomain === "localhost") {
    return { usePublicDomain: false, devPrefix: false }
  }
  if (bunEnv === "production") {
    return { usePublicDomain: true, devPrefix: false }
  }
  if (hasFlag("dev-domain")) {
    return { usePublicDomain: true, devPrefix: true }
  }
  if (hasFlag("no-dev-domain")) {
    return { usePublicDomain: false, devPrefix: false }
  }
  const answer = prompt(`Use https://dev-<app>.${baseDomain} for browser URLs (Cloudflare Tunnel)? (y/N):`, "y")?.trim().toLowerCase()
  const yes = answer === "" || answer === "y" || answer === "yes"
  return { usePublicDomain: yes, devPrefix: yes }
}

function resolveBaseDomain(bunEnv: BunEnvMode, currentDomain?: string): string {
  const fromArg = parseFlag("domain") ?? parseFlag("base-domain")
  const defaultDomain = currentDomain ?? (bunEnv === "production" ? "" : "localhost")
  const raw = (fromArg ?? prompt(`Base domain${bunEnv === "production" ? " (e.g. example.com)" : ""}:`, defaultDomain) ?? defaultDomain).trim()
  const cleaned = raw.replace(/^https?:\/\//i, "").replace(/\/+$/, "")

  if (!cleaned) {
    console.error("Base domain is required.")
    process.exit(1)
  }

  return cleaned
}

function updateConfigFiles(rootConfig: RootConfig, appNames: string[], infisicalEnv: string, projectId: string, domain: string): void {
  rootConfig.domain = domain
  rootConfig.infisical = {
    ...rootConfig.infisical,
    env: infisicalEnv,
    projectId,
  }
  writeFileSync(CONFIG_PATH, JSON.stringify(rootConfig, null, 2) + "\n", "utf-8")

  for (const app of appNames) {
    const lower = app.toLowerCase()
    const appConfigPath = resolve(ROOT_DIR, app, `${lower}.json`)
    if (!existsSync(appConfigPath)) continue
    const appCfg = JSON.parse(readFileSync(appConfigPath, "utf-8")) as AppConfig
    appCfg.infisical = {
      env: infisicalEnv,
      path: appCfg.infisical?.path ?? `/${lower}`,
      projectId,
    }
    writeFileSync(appConfigPath, JSON.stringify(appCfg, null, 2) + "\n", "utf-8")
  }
}

const folderSecretsCache = new Map<string, Record<string, string>>()

function stripInfisicalBanner(raw: string): string {
  if (!raw.includes("Welcome to Infisical!") && !raw.includes("Quick links")) {
    return raw.trim()
  }
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  // Infisical prints its login banner before the actual secret value on stdout.
  return lines[lines.length - 1] ?? ""
}

function loadFolderSecrets(env: string, path: string, projectId: string): Record<string, string> {
  const cacheKey = `${projectId}:${env}:${path}`
  const cached = folderSecretsCache.get(cacheKey)
  if (cached) return cached

  const proc = Bun.spawnSync(
    ["infisical", "export", "--env", env, "--path", path, "--projectId", projectId, "--format", "json", "--silent"],
    { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" }
  )
  const map: Record<string, string> = {}
  if (proc.exitCode === 0) {
    const raw = proc.stdout.toString()
    const jsonStart = raw.indexOf("[")
    const jsonEnd = raw.lastIndexOf("]")
    if (jsonStart !== -1 && jsonEnd > jsonStart) {
      try {
        const items = JSON.parse(raw.slice(jsonStart, jsonEnd + 1)) as Array<{ key?: string; value?: string }>
        for (const item of items) {
          if (item.key && typeof item.value === "string" && item.value.length > 0) {
            map[item.key] = stripInfisicalBanner(item.value)
          }
        }
      } catch {
        // Ignore malformed output and fall back cleanly
      }
    }
  }
  folderSecretsCache.set(cacheKey, map)
  return map
}

function getSecret(env: string, path: string, projectId: string, key: string): string | null {
  const secrets = loadFolderSecrets(env, path, projectId)
  const val = secrets[key]?.trim()
  return val && val.length > 0 ? val : null
}

function parseDotEnv(filePath: string): Record<string, string> {
  if (!existsSync(filePath)) return {}
  const parsed: Record<string, string> = {}
  const lines = readFileSync(filePath, "utf-8").split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim()
    if (!line || line.startsWith("#")) continue
    const eqIdx = line.indexOf("=")
    if (eqIdx <= 0) continue
    const key = line.slice(0, eqIdx).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eqIdx + 1).trim()
    if ((val.startsWith('"') && !val.endsWith('"')) || (val.startsWith("'") && !val.endsWith("'"))) {
      const quote = val[0]
      const parts = [val.slice(1)]
      while (i + 1 < lines.length) {
        i++
        const nextLine = lines[i]
        if (nextLine.trimEnd().endsWith(quote)) {
          parts.push(nextLine.trimEnd().slice(0, -1))
          break
        }
        parts.push(nextLine)
      }
      val = parts.join("\n")
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    parsed[key] = stripInfisicalBanner(val)
  }
  return parsed
}

/** Collects every declared env key from `<App>/Elysia/.env.example` (including commented `# KEY=`) and `<App>/Elysia/src/env.ts`. */
function collectDeclaredEnvKeys(app: string): string[] {
  const keys = new Set<string>()
  const examplePath = resolve(ROOT_DIR, app, "Elysia", ".env.example")
  if (existsSync(examplePath)) {
    for (const rawLine of readFileSync(examplePath, "utf-8").split(/\r?\n/)) {
      const match = /^(?:#\s*)?([A-Z][A-Z0-9_]*)\s*=/.exec(rawLine.trim())
      if (match) keys.add(match[1])
    }
  }

  const envTsPath = resolve(ROOT_DIR, app, "Elysia", "src", "env.ts")
  if (existsSync(envTsPath)) {
    const text = readFileSync(envTsPath, "utf-8")
    for (const m of text.matchAll(/^\s*([A-Z][A-Z0-9_]*)\s*:\s*env(?:String|Number|Bool|Url|Custom)\s*\(/gm)) {
      keys.add(m[1])
    }
    for (const m of text.matchAll(/\bkey\s*:\s*["']([A-Z][A-Z0-9_]*)["']/g)) {
      keys.add(m[1])
    }
  }

  return [...keys]
}

function formatDotEnvValue(value: string): string {
  if (!value) return ""
  if (/[\s#"']/.test(value)) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
  }
  return value
}

const SAFE_EXAMPLE_KEYS = new Set([
  "NEXT_TELEMETRY_DISABLED",
  "NODE_ENV",
  "BUN_ENV",
  "MODE",
  "BASE_DOMAIN",
  "ELYSIA_PORT",
  "ELYSIA_URL",
  "NEXT_URL",
  "APP_URL",
  "OIDC_ISSUER",
  "MONGO_DB",
  "MONGO_HOST",
  "MONGO_PORT",
  "MONGO_USER",
  "REDIS_DB",
  "REDIS_HOST",
  "REDIS_PORT",
  "S3_ACCESS_KEY",
  "S3_BUCKET",
  "S3_REGION",
  "S3_URL",
])

function toExampleEnvValue(key: string, value: string, app: string): string {
  const lower = app.toLowerCase()
  if (key === "DATABASE_URL") return `mongodb://${lower}:<password>@localhost:27017/${lower}-dev?authSource=admin`
  if (key === "REDIS_URL") return "redis://localhost:6379/0"
  if (SAFE_EXAMPLE_KEYS.has(key)) return formatDotEnvValue(value)
  return ""
}

function writeAppEnvExample(app: string, envs: Record<string, string>): string {
  const examplePath = resolve(ROOT_DIR, app, "Elysia", ".env.example")
  mkdirSync(dirname(examplePath), { recursive: true })
  const lines = Object.entries(envs).map(([k, v]) => `${k}=${toExampleEnvValue(k, v, app)}`)
  writeFileSync(examplePath, lines.join("\n") + "\n", "utf-8")
  return examplePath
}

function writeAppDotEnv(app: string, envs: Record<string, string>): string {
  const envPath = resolve(ROOT_DIR, app, "Elysia", ".env")
  mkdirSync(dirname(envPath), { recursive: true })
  const lines = Object.entries(envs).map(([k, v]) => `${k}=${formatDotEnvValue(v)}`)
  writeFileSync(envPath, lines.join("\n") + "\n", { encoding: "utf-8", mode: 0o600 })
  try {
    chmodSync(envPath, 0o600)
  } catch {
    // chmod is a no-op on Windows
  }
  return envPath
}

function interpolateEnvTemplate(
  template: string,
  ctx: {
    app: string
    appUrl: string
    eleuthiaUrl: string
    baseDomain: string
    hostFor: (dockerName: string) => string
  }
): string {
  return template
    .replace(/\{app\}/g, ctx.app)
    .replace(/\{appUrl\}/g, ctx.appUrl)
    .replace(/\{eleuthiaUrl\}/g, ctx.eleuthiaUrl)
    .replace(/\{baseDomain\}/g, ctx.baseDomain)
    .replace(/\{host:([a-zA-Z0-9_-]+)\}/g, (_, service: string) => ctx.hostFor(service))
}

function generateKeypairValues(alg: string): { public: string; private: string } {
  if (alg === "ml-dsa-65") {
    const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-65" as Parameters<typeof generateKeyPairSync>[0])
    return {
      private: privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim().replace(/\r?\n/g, "\\n"),
      public: publicKey.export({ type: "spki", format: "pem" }).toString().trim().replace(/\r?\n/g, "\\n"),
    }
  }
  if (alg === "prime256v1") {
    const ecdh = createECDH("prime256v1")
    ecdh.generateKeys()
    return {
      public: ecdh.getPublicKey().toString("base64url"),
      private: ecdh.getPrivateKey().toString("base64url"),
    }
  }
  throw new Error(`Unsupported keypair algorithm in envs config: ${alg}`)
}

function loadAppExtraEnvs(
  lower: string,
  infisicalEnv: string,
  folderPath: string,
  projectId: string,
  localEnv: Record<string, string>,
  ctx: {
    app: string
    appUrl: string
    eleuthiaUrl: string
    baseDomain: string
    hostFor: (dockerName: string) => string
  }
): Record<string, string> {
  const extraPath = resolve(import.meta.dir, "envs", `${lower}.json`)
  if (!existsSync(extraPath)) return {}

  const spec = JSON.parse(readFileSync(extraPath, "utf-8")) as Record<string, string>
  const result: Record<string, string> = {}
  const keypairCache = new Map<string, { public: string; private: string }>()
  const lookup = (key: string) => getSecret(infisicalEnv, folderPath, projectId, key) ?? (localEnv[key]?.trim() ? localEnv[key] : null)

  // Pre-resolve keypairs so public and private share the same pair if either is missing
  const keypairGroups = new Map<string, Array<{ key: string; part: "public" | "private" }>>()
  for (const [key, expr] of Object.entries(spec)) {
    const kpMatch = /^keypair\(\s*([^,]+?)\s*,\s*(public|private)\s*\)$/.exec(expr.trim())
    if (!kpMatch) continue
    const alg = kpMatch[1]
    const part = kpMatch[2] as "public" | "private"
    const list = keypairGroups.get(alg) ?? []
    list.push({ key, part })
    keypairGroups.set(alg, list)
  }

  for (const [alg, entries] of keypairGroups.entries()) {
    const existing = entries.map((e) => ({ ...e, val: lookup(e.key) }))
    if (existing.every((e) => e.val !== null)) {
      for (const e of existing) {
        result[e.key] = e.val!
      }
    } else {
      const pair = keypairCache.get(alg) ?? generateKeypairValues(alg)
      keypairCache.set(alg, pair)
      for (const e of entries) {
        result[e.key] = pair[e.part]
      }
    }
  }

  for (const [key, rawExpr] of Object.entries(spec)) {
    if (key in result) continue
    const expr = rawExpr.trim()

    const genMatch = /^generate\(\s*(\d+)(?:\s*,\s*(hex|base64url|base64))?\s*\)$/.exec(expr)
    if (genMatch) {
      const bytes = Number(genMatch[1])
      const encoding = (genMatch[2] as BufferEncoding | undefined) ?? "hex"
      result[key] = lookup(key) ?? randomBytes(bytes).toString(encoding)
      continue
    }

    const existingOrMatch = /^existingOr\(([\s\S]*)\)$/.exec(expr)
    if (existingOrMatch) {
      result[key] = lookup(key) ?? interpolateEnvTemplate(existingOrMatch[1], ctx)
      continue
    }

    const valueMatch = /^value\(([\s\S]*)\)$/.exec(expr)
    const tpl = valueMatch ? valueMatch[1] : expr
    result[key] = interpolateEnvTemplate(tpl, ctx)
  }

  return result
}

function buildDiscoverySeeds(config: RootConfig, currentApp: string, hostFor: (dockerName: string) => string): string {
  const seeds: string[] = []
  for (const [name, entry] of Object.entries(config.apps ?? {})) {
    if (name === "Hephaestus" || name === currentApp) continue
    const enabled = typeof entry === "boolean" ? entry : entry?.enabled !== false
    if (!enabled) continue
    const lower = name.toLowerCase()
    const cfgPath = resolve(ROOT_DIR, name, `${lower}.json`)
    if (!existsSync(cfgPath)) continue
    const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as AppConfig
    if (typeof cfg.elysia?.port !== "number") continue
    seeds.push(`http://${hostFor(lower)}:${cfg.elysia.port}`)
  }
  return seeds.join(",")
}

function buildAppEnvs(
  app: string,
  rootConfig: RootConfig,
  bunEnv: BunEnvMode,
  hostTarget: { hostMode: HostMode; customIp: string },
  baseDomain: string,
  publicUrlMode: { usePublicDomain: boolean; devPrefix: boolean },
  infisicalEnv: string,
  folderPath: string,
  projectId: string,
  internalServiceSecret: string
): Record<string, string> {
  const lower = app.toLowerCase()
  const isProd = bunEnv === "production"
  const hostFor = (dockerName: string) => (hostTarget.hostMode === "docker" ? dockerName : hostTarget.customIp)
  const localEnv = parseDotEnv(resolve(ROOT_DIR, app, "Elysia", ".env"))
  const lookup = (key: string) => getSecret(infisicalEnv, folderPath, projectId, key) ?? (localEnv[key]?.trim() ? localEnv[key] : null)

  const appConfigPath = resolve(ROOT_DIR, app, `${lower}.json`)
  const appCfg = existsSync(appConfigPath) ? (JSON.parse(readFileSync(appConfigPath, "utf-8")) as AppConfig) : {}
  const nextPort = appCfg.next?.port ?? 10000
  const elysiaPort = appCfg.elysia?.port ?? 11000

  const urlPrefix = publicUrlMode.devPrefix ? "dev-" : ""
  const appUrl = publicUrlMode.usePublicDomain ? `https://${urlPrefix}${lower}.${baseDomain}` : `http://${hostFor(lower)}:${nextPort}`
  const elysiaUrl = publicUrlMode.usePublicDomain ? `https://${urlPrefix}${lower}.${baseDomain}` : `http://${hostFor(lower)}:${elysiaPort}`
  const eleuthiaUrl = publicUrlMode.usePublicDomain ? `https://${urlPrefix}eleuthia.${baseDomain}` : `http://${hostFor("eleuthia")}:11000`
  const discoveryUrl = hostTarget.hostMode === "docker" ? `http://${hostFor(lower)}:${elysiaPort}` : (lookup("DISCOVERY_URL") ?? "")
  const discoverySeeds = hostTarget.hostMode === "docker" ? buildDiscoverySeeds(rootConfig, app, hostFor) : (lookup("DISCOVERY_SEEDS") ?? "")

  const rateLimitSecret = lookup("RATE_LIMIT_SECRET") ?? randomBytes(32).toString("hex")
  const encryptionKey = lookup("ENCRYPTION_KEY") ?? randomBytes(32).toString("hex")

  // MongoDB (per-app user, password, and DB)
  const mongoHost = hostFor("mongo")
  const mongoPort = "27017"
  const mongoDb = isProd ? lower : `${lower}-dev`
  const mongoUser = lower
  const mongoPass = lookup("MONGO_PASS") ?? randomBytes(24).toString("hex")
  const databaseUrl = `mongodb://${mongoUser}:${mongoPass}@${mongoHost}:${mongoPort}/${mongoDb}?authSource=admin`

  // Redis (0 for dev, 1 for prod)
  const redisHost = hostFor("redis")
  const redisPort = "6379"
  const redisDb = isProd ? "1" : "0"
  const redisPassword = lookup("REDIS_PASSWORD") ?? ""
  const redisAuth = redisPassword ? `:${redisPassword}@` : ""
  const redisUrl = `redis://${redisAuth}${redisHost}:${redisPort}/${redisDb}`

  // S3 / RustFS (per-app access/secret key)
  const s3Url = `http://${hostFor("rustfs")}:9000`
  const s3Region = "us-east-1"
  const s3Bucket = `${lower}-assets`
  const s3AccessKey = lower
  const s3SecretKey = lookup("S3_SECRET_KEY") ?? randomBytes(24).toString("hex")

  const envs: Record<string, string> = {
    NEXT_TELEMETRY_DISABLED: "1",
    NODE_ENV: bunEnv,
    BUN_ENV: bunEnv,
    MODE: bunEnv,
    BASE_DOMAIN: baseDomain,
    ELYSIA_PORT: String(elysiaPort),
    ELYSIA_URL: elysiaUrl,
    NEXT_URL: appUrl,
    APP_URL: appUrl,
    OIDC_ISSUER: eleuthiaUrl,
    ENCRYPTION_KEY: encryptionKey,
    INTERNAL_SERVICE_SECRET: internalServiceSecret,
    RATE_LIMIT_SECRET: rateLimitSecret,
    MONGO_DB: mongoDb,
    MONGO_HOST: mongoHost,
    MONGO_PASS: mongoPass,
    MONGO_PORT: mongoPort,
    MONGO_USER: mongoUser,
    DATABASE_URL: databaseUrl,
    REDIS_DB: redisDb,
    REDIS_HOST: redisHost,
    REDIS_PORT: redisPort,
    REDIS_PASSWORD: redisPassword,
    REDIS_URL: redisUrl,
    S3_ACCESS_KEY: s3AccessKey,
    S3_BUCKET: s3Bucket,
    S3_REGION: s3Region,
    S3_SECRET_KEY: s3SecretKey,
    S3_URL: s3Url,
    DISCOVERY_URL: discoveryUrl,
    DISCOVERY_SEEDS: discoverySeeds,
  }

  Object.assign(
    envs,
    loadAppExtraEnvs(lower, infisicalEnv, folderPath, projectId, localEnv, {
      app: lower,
      appUrl,
      eleuthiaUrl,
      baseDomain,
      hostFor,
    })
  )

  // Ensure every env declared in `<App>/Elysia/.env.example` and `src/env.ts` exists:
  // preserve any existing value from Infisical or local `.env`, otherwise leave empty.
  for (const key of collectDeclaredEnvKeys(app)) {
    if (key in envs) continue
    envs[key] = lookup(key) ?? ""
  }

  // Also preserve any additional custom keys already present in local `.env`
  for (const [key, val] of Object.entries(localEnv)) {
    if (key === "ELEUTHIA_URL") continue
    if (!(key in envs)) {
      envs[key] = val
    }
  }

  return envs
}

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json at " + CONFIG_PATH)
    process.exit(1)
  }

  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
  const appNames = Object.keys(config.apps ?? {}).filter((name) => name !== "Hephaestus")

  const { infisicalEnv, projectId } = resolveInfisicalConfig(config.infisical?.env, config.infisical?.projectId)
  const bunEnv = resolveBunEnv()
  const baseDomain = resolveBaseDomain(bunEnv, config.domain)
  const hostTarget = resolveHostTarget()
  const publicUrlMode = resolvePublicUrlMode(bunEnv, baseDomain)

  updateConfigFiles(config, appNames, infisicalEnv, projectId, baseDomain)
  console.log(`Updated namelessliberty.json and app configs (env=${infisicalEnv}, projectId=${projectId}, domain=${baseDomain}).`)

  let sharedInternalSecret: string | null = null
  for (const app of appNames) {
    sharedInternalSecret = getSecret(infisicalEnv, `/${app.toLowerCase()}`, projectId, "INTERNAL_SERVICE_SECRET")
    if (sharedInternalSecret) break
  }
  const internalServiceSecret = sharedInternalSecret ?? randomBytes(32).toString("hex")

  for (const app of appNames) {
    const folderName = app.toLowerCase()
    const folderPath = `/${folderName}`

    console.log(`\n[${app}] Creating folder ${folderPath} (env=${infisicalEnv})...`)
    const folderProc = Bun.spawnSync(["infisical", "secrets", "folders", "create", "--name", folderName, "--path", "/", "--env", infisicalEnv, "--projectId", projectId], { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" })

    if (folderProc.exitCode !== 0) {
      const errText = folderProc.stderr.toString()
      if (!errText.toLowerCase().includes("already exists")) {
        console.warn(`[${app}] folder create notice: ${errText.trim()}`)
      }
    }

    const appEnvs = buildAppEnvs(app, config, bunEnv, hostTarget, baseDomain, publicUrlMode, infisicalEnv, folderPath, projectId, internalServiceSecret)
    const writtenPath = writeAppDotEnv(app, appEnvs)
    const examplePath = writeAppEnvExample(app, appEnvs)
    console.log(`[${app}] Wrote ${Object.keys(appEnvs).length} env keys to ${writtenPath} and ${examplePath}`)

    const envPairs = Object.entries(appEnvs)
      .filter(([, v]) => v.length > 0)
      .map(([k, v]) => `${k}=${v}`)

    console.log(`[${app}] Setting base envs in ${folderPath}...`)
    const setProc = Bun.spawnSync(["infisical", "secrets", "set", "--env", infisicalEnv, "--path", folderPath, "--projectId", projectId, ...envPairs], { cwd: ROOT_DIR, stdout: "inherit", stderr: "inherit" })

    if (setProc.exitCode !== 0) {
      console.error(`[${app}] Failed to set base envs (exit ${setProc.exitCode})`)
      process.exit(setProc.exitCode)
    }
  }

  console.log("\nDone setting up Infisical folders and base envs!")
}

await main()
