import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { MongoClient } from "mongodb"

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean }>
}

const ROOT_DIR = resolve(import.meta.dir, "../..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")
const MONGO_ENV_PATH = resolve(ROOT_DIR, ".env.mongo")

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

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json")
    process.exit(1)
  }

  const rootEnv = { ...parseDotEnv(MONGO_ENV_PATH), ...Bun.env }
  const rootUser = rootEnv.MONGO_INITDB_ROOT_USERNAME
  const rootPass = rootEnv.MONGO_INITDB_ROOT_PASSWORD
  const mongoHost = rootEnv.MONGO_HOST || "localhost"
  const mongoPort = rootEnv.MONGO_PORT || "27017"

  if (!rootUser || !rootPass) {
    console.error("Missing MONGO_INITDB_ROOT_USERNAME or MONGO_INITDB_ROOT_PASSWORD (set in .env.mongo or environment).")
    process.exit(1)
  }

  const uri = `mongodb://${encodeURIComponent(rootUser)}:${encodeURIComponent(rootPass)}@${mongoHost}:${mongoPort}/admin?authSource=admin`
  const client = new MongoClient(uri)

  try {
    await client.connect()
    const adminDb = client.db("admin")

    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
    const appNames = Object.keys(config.apps ?? {}).filter((name) => name !== "Hephaestus")

    for (const app of appNames) {
      const lower = app.toLowerCase()
      const appCfgPath = resolve(ROOT_DIR, app, `${lower}.json`)
      if (existsSync(appCfgPath)) {
        const appCfg = JSON.parse(readFileSync(appCfgPath, "utf-8")) as {
          database?: { enabled?: boolean }
        }
        if (appCfg.database?.enabled === false) {
          console.log(`[${app}] skipped (database.enabled is false)`)
          continue
        }
      }
      const appEnvPath = resolve(ROOT_DIR, app, "Elysia", ".env")
      const appEnv = parseDotEnv(appEnvPath)

      const user = appEnv.MONGO_USER
      const pwd = appEnv.MONGO_PASS
      const dbName = appEnv.MONGO_DB

      if (!user || !pwd || !dbName) {
        console.warn(`[${app}] skipped (missing MONGO_USER/MONGO_PASS/MONGO_DB in Elysia/.env)`)
        continue
      }

      const roles = [
        { role: "readWrite", db: dbName },
        { role: "dbAdmin", db: dbName },
      ]
      const info = (await adminDb.command({ usersInfo: user })) as {
        users?: { user: string }[]
      }

      if (!info.users || info.users.length === 0) {
        await adminDb.command({ createUser: user, pwd, roles })
        console.log(`[${app}] created Mongo user "${user}" for db "${dbName}"`)
      } else {
        await adminDb.command({ updateUser: user, pwd, roles })
        console.log(`[${app}] synced Mongo user "${user}" for db "${dbName}"`)
      }
    }
  } finally {
    await client.close()
  }

  console.log("Mongo setup complete.")
}

await main()
