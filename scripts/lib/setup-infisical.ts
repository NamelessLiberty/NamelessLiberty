import { createECDH, generateKeyPairSync, randomBytes } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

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

function getSecret(env: string, path: string, projectId: string, key: string): string | null {
  const proc = Bun.spawnSync(["infisical", "secrets", "get", key, "--env", env, "--path", path, "--projectId", projectId, "--plain"], { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" })
  if (proc.exitCode !== 0) return null
  const val = proc.stdout.toString().trim()
  return val.length > 0 ? val : null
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
    const existing = entries.map((e) => ({ ...e, val: getSecret(infisicalEnv, folderPath, projectId, e.key) }))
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
      result[key] = getSecret(infisicalEnv, folderPath, projectId, key) ?? randomBytes(bytes).toString(encoding)
      continue
    }

    const existingOrMatch = /^existingOr\(([\s\S]*)\)$/.exec(expr)
    if (existingOrMatch) {
      result[key] = getSecret(infisicalEnv, folderPath, projectId, key) ?? interpolateEnvTemplate(existingOrMatch[1], ctx)
      continue
    }

    const valueMatch = /^value\(([\s\S]*)\)$/.exec(expr)
    const tpl = valueMatch ? valueMatch[1] : expr
    result[key] = interpolateEnvTemplate(tpl, ctx)
  }

  return result
}

function buildAppEnvs(
  app: string,
  bunEnv: BunEnvMode,
  hostTarget: { hostMode: HostMode; customIp: string },
  baseDomain: string,
  infisicalEnv: string,
  folderPath: string,
  projectId: string,
  internalServiceSecret: string
): Record<string, string> {
  const lower = app.toLowerCase()
  const isProd = bunEnv === "production"
  const hostFor = (dockerName: string) => (hostTarget.hostMode === "docker" ? dockerName : hostTarget.customIp)

  const appConfigPath = resolve(ROOT_DIR, app, `${lower}.json`)
  const appCfg = existsSync(appConfigPath) ? (JSON.parse(readFileSync(appConfigPath, "utf-8")) as AppConfig) : {}
  const nextPort = appCfg.next?.port ?? 10000

  const appUrl = isProd ? `https://${lower}.${baseDomain}` : `http://${hostFor(lower)}:${nextPort}`
  const eleuthiaUrl = isProd ? `https://eleuthia.${baseDomain}` : `http://${hostFor("eleuthia")}:11005`

  const rateLimitSecret = getSecret(infisicalEnv, folderPath, projectId, "RATE_LIMIT_SECRET") ?? randomBytes(32).toString("hex")
  const encryptionKey = getSecret(infisicalEnv, folderPath, projectId, "ENCRYPTION_KEY") ?? randomBytes(32).toString("hex")

  // MongoDB (per-app user, password, and DB)
  const mongoHost = hostFor("mongo")
  const mongoPort = "27017"
  const mongoDb = isProd ? lower : `${lower}-dev`
  const mongoUser = lower
  const mongoPass = getSecret(infisicalEnv, folderPath, projectId, "MONGO_PASS") ?? randomBytes(24).toString("hex")
  const databaseUrl = `mongodb://${mongoUser}:${mongoPass}@${mongoHost}:${mongoPort}/${mongoDb}?authSource=admin`

  // Redis (0 for dev, 1 for prod)
  const redisHost = hostFor("redis")
  const redisPort = "6379"
  const redisDb = isProd ? "1" : "0"
  const redisPassword = getSecret(infisicalEnv, folderPath, projectId, "REDIS_PASSWORD")
  const redisAuth = redisPassword ? `:${redisPassword}@` : ""
  const redisUrl = `redis://${redisAuth}${redisHost}:${redisPort}/${redisDb}`

  // S3 / RustFS (per-app access/secret key)
  const s3Url = `http://${hostFor("rustfs")}:9000`
  const s3Region = "us-east-1"
  const s3AccessKey = lower
  const s3SecretKey = getSecret(infisicalEnv, folderPath, projectId, "S3_SECRET_KEY") ?? randomBytes(24).toString("hex")

  const envs: Record<string, string> = {
    NEXT_TELEMETRY_DISABLED: "1",
    BUN_ENV: bunEnv,
    BASE_DOMAIN: baseDomain,
    APP_URL: appUrl,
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
    REDIS_URL: redisUrl,
    S3_ACCESS_KEY: s3AccessKey,
    S3_REGION: s3Region,
    S3_SECRET_KEY: s3SecretKey,
    S3_URL: s3Url,
    ELEUTHIA_URL: eleuthiaUrl,
  }

  if (redisPassword) {
    envs.REDIS_PASSWORD = redisPassword
  }

  Object.assign(
    envs,
    loadAppExtraEnvs(lower, infisicalEnv, folderPath, projectId, {
      app: lower,
      appUrl,
      eleuthiaUrl,
      baseDomain,
      hostFor,
    })
  )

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

    const appEnvs = buildAppEnvs(app, bunEnv, hostTarget, baseDomain, infisicalEnv, folderPath, projectId, internalServiceSecret)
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
