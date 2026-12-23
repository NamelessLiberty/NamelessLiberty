import { createHmac, createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean }>
}

const ROOT_DIR = resolve(import.meta.dir, "../..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")
const RUSTFS_ENV_PATH = resolve(ROOT_DIR, ".env.rustfs")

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

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex")
}

function hmac(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest()
}

async function signedFetch(
  endpoint: string,
  method: string,
  path: string,
  accessKey: string,
  secretKey: string,
  region: string,
  body?: string,
  contentType?: string
): Promise<Response> {
  const url = new URL(`${endpoint.replace(/\/$/, "")}${path}`)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "")
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256Hex(body ?? "")

  const headers: Record<string, string> = {
    host: url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  }
  if (contentType) headers["content-type"] = contentType

  const sortedKeys = Object.keys(headers).sort()
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join("")
  const signedHeaders = sortedKeys.join(";")
  const canonicalQuery = url.searchParams.toString()
  const canonicalRequest = [method, url.pathname, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join("\n")

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, credentialScope, sha256Hex(canonicalRequest)].join("\n")

  const kDate = hmac(`AWS4${secretKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, "s3")
  const kSigning = hmac(kService, "aws4_request")
  const signature = createHmac("sha256", kSigning).update(stringToSign).digest("hex")

  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKey}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  return fetch(url.toString(), {
    method,
    headers,
    body,
  })
}

async function ensureBucket(endpoint: string, bucket: string, accessKey: string, secretKey: string, region: string) {
  const headRes = await signedFetch(endpoint, "HEAD", `/${bucket}`, accessKey, secretKey, region)
  if (headRes.ok) {
    console.log(`[bucket:${bucket}] already exists`)
    return
  }
  const createRes = await signedFetch(endpoint, "PUT", `/${bucket}`, accessKey, secretKey, region)
  if (createRes.ok || createRes.status === 409) {
    console.log(`[bucket:${bucket}] created`)
    return
  }
  throw new Error(`Failed to create bucket ${bucket} (${createRes.status}): ${await createRes.text()}`)
}

async function ensureServiceAccount(
  endpoint: string,
  rootKey: string,
  rootSecret: string,
  region: string,
  appName: string,
  appAccessKey: string,
  appSecretKey: string,
  bucketPrefix: string
) {
  const policy = JSON.stringify({
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["s3:*"],
        Resource: [`arn:aws:s3:::${bucketPrefix}*`, `arn:aws:s3:::${bucketPrefix}*/*`],
      },
    ],
  })

  const payload = JSON.stringify({
    accessKey: appAccessKey,
    secretKey: appSecretKey,
    name: `${appName}_service_account`,
    description: `Scoped S3 credentials for ${appName}`,
    policy,
  })

  const res = await signedFetch(
    endpoint,
    "PUT",
    "/rustfs/admin/v3/add-service-account",
    rootKey,
    rootSecret,
    region,
    payload,
    "application/json"
  )

  if (res.ok) {
    console.log(`[${appName}] service account '${appAccessKey}' configured`)
    return
  }

  const text = await res.text()
  if (res.status === 409 || text.toLowerCase().includes("exist")) {
    console.log(`[${appName}] service account '${appAccessKey}' already exists`)
    return
  }
  console.warn(`[${appName}] warning creating service account '${appAccessKey}' (${res.status}): ${text}`)
}

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json")
    process.exit(1)
  }

  const rootEnv = { ...parseDotEnv(RUSTFS_ENV_PATH), ...Bun.env }
  const rootKey = rootEnv.RUSTFS_ACCESS_KEY
  const rootSecret = rootEnv.RUSTFS_SECRET_KEY
  const rustfsHost = rootEnv.RUSTFS_HOST || "localhost"
  const rustfsPort = rootEnv.RUSTFS_PORT || "9000"
  const region = rootEnv.S3_REGION || "us-east-1"
  const endpoint = `http://${rustfsHost}:${rustfsPort}`

  if (!rootKey || !rootSecret) {
    console.error("Missing RUSTFS_ACCESS_KEY or RUSTFS_SECRET_KEY (set in .env.rustfs or environment).")
    process.exit(1)
  }

  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
  const appNames = Object.keys(config.apps ?? {}).filter((name) => name !== "Hephaestus")

  for (const app of appNames) {
    const lower = app.toLowerCase()
    const appEnv = parseDotEnv(resolve(ROOT_DIR, app, `.env.${lower}`))
    const appAccessKey = appEnv.S3_ACCESS_KEY
    const appSecretKey = appEnv.S3_SECRET_KEY

    if (!appAccessKey || !appSecretKey) {
      console.warn(`[${app}] skipped (missing S3_ACCESS_KEY/S3_SECRET_KEY in .env.${lower})`)
      continue
    }

    const bucket = `${lower}-assets`
    await ensureBucket(endpoint, bucket, rootKey, rootSecret, region)
    await ensureServiceAccount(endpoint, rootKey, rootSecret, region, app, appAccessKey, appSecretKey, `${lower}-`)
  }

  console.log("RustFS setup complete.")
}

void main()
