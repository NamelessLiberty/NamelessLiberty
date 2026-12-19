import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

type BunEnvMode = "development" | "production";

interface RootConfig {
  infisical?: {
    env?: string;
    projectId?: string;
  };
  apps?: Record<string, boolean | { enabled: boolean }>;
}

const ROOT_DIR = resolve(import.meta.dir, "..");
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json");

function parseBunEnvArg(): BunEnvMode | null {
  for (let i = 2; i < Bun.argv.length; i++) {
    const arg = Bun.argv[i];
    if (arg === "--bun-env" && Bun.argv[i + 1]) {
      const val = Bun.argv[++i];
      if (val === "development" || val === "production") return val;
    }
    if (arg.startsWith("--bun-env=")) {
      const val = arg.slice(10);
      if (val === "development" || val === "production") return val;
    }
  }
  return null;
}

async function resolveBunEnv(): Promise<BunEnvMode> {
  const fromArg = parseBunEnvArg();
  if (fromArg) return fromArg;

  const answer = prompt(
    "Select BUN_ENV (development / production):",
    "development",
  )?.trim();
  if (answer === "development" || answer === "production") {
    return answer;
  }
  console.error('Invalid BUN_ENV. Choose "development" or "production".');
  process.exit(1);
}

function getSecret(
  env: string,
  path: string,
  projectId: string,
  key: string,
): string | null {
  const proc = Bun.spawnSync(
    [
      "infisical",
      "secrets",
      "get",
      key,
      "--env",
      env,
      "--path",
      path,
      "--projectId",
      projectId,
      "--plain",
    ],
    { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) return null;
  const val = proc.stdout.toString().trim();
  return val.length > 0 ? val : null;
}

function buildAppEnvs(
  app: string,
  appIndex: number,
  bunEnv: BunEnvMode,
  infisicalEnv: string,
  folderPath: string,
  projectId: string,
): Record<string, string> {
  const lower = app.toLowerCase();
  const isProd = bunEnv === "production";

  const rateLimitSecret =
    getSecret(infisicalEnv, folderPath, projectId, "RATE_LIMIT_SECRET") ??
    randomBytes(32).toString("hex");

  // Postgres (per-app user, password, and DB)
  const pgHost = isProd ? "postgres" : "localhost";
  const pgPort = "5432";
  const pgDb = isProd ? lower : `${lower}-dev`;
  const pgUser = lower;
  const pgPass =
    getSecret(infisicalEnv, folderPath, projectId, "POSTGRE_PASS") ??
    randomBytes(24).toString("hex");
  const databaseUrl = `postgresql://${pgUser}:${pgPass}@${pgHost}:${pgPort}/${pgDb}`;

  // Redis (0 for dev, 1 for prod)
  const redisHost = isProd ? "redis" : "localhost";
  const redisPort = "6379";
  const redisDb = isProd ? "1" : "0";
  const redisPassword = getSecret(
    infisicalEnv,
    folderPath,
    projectId,
    "REDIS_PASSWORD",
  );
  const redisAuth = redisPassword ? `:${redisPassword}@` : "";
  const redisUrl = `redis://${redisAuth}${redisHost}:${redisPort}/${redisDb}`;

  // S3 / RustFS (per-app access/secret key)
  const s3Url = isProd ? "http://rustfs:9000" : "http://localhost:9000";
  const s3Region = "us-east-1";
  const s3AccessKey = lower;
  const s3SecretKey =
    getSecret(infisicalEnv, folderPath, projectId, "S3_SECRET_KEY") ??
    randomBytes(24).toString("hex");

  const envs: Record<string, string> = {
    NEXT_TELEMETRY_DISABLED: "1",
    BUN_ENV: bunEnv,
    RATE_LIMIT_SECRET: rateLimitSecret,
    POSTGRE_DB: pgDb,
    POSTGRE_HOST: pgHost,
    POSTGRE_PASS: pgPass,
    POSTGRE_PORT: pgPort,
    POSTGRE_USER: pgUser,
    DATABASE_URL: databaseUrl,
    REDIS_DB: redisDb,
    REDIS_HOST: redisHost,
    REDIS_PORT: redisPort,
    REDIS_URL: redisUrl,
    S3_ACCESS_KEY: s3AccessKey,
    S3_REGION: s3Region,
    S3_SECRET_KEY: s3SecretKey,
    S3_URL: s3Url,
    ELEUTHIA_URL: isProd ? "http://eleuthia:11005" : "http://localhost:11005",
  };

  if (redisPassword) {
    envs.REDIS_PASSWORD = redisPassword;
  }
  if (lower === "kiroshi") {
    envs.SEARXNG_URL = isProd ? "http://searxng:8080" : "http://localhost:8080";
  }
  if (lower === "apertune") {
    envs.DEEMIX_URL = isProd ? "http://deemix:6595" : "http://localhost:6595";
  }

  return envs;
}

async function main() {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json at " + CONFIG_PATH);
    process.exit(1);
  }

  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig;
  const infisicalEnv = config.infisical?.env?.trim();
  const projectId = config.infisical?.projectId?.trim();

  if (!infisicalEnv || !projectId) {
    console.error(
      "Both infisical.env and infisical.projectId must be set in namelessliberty.json.",
    );
    process.exit(1);
  }

  const bunEnv = await resolveBunEnv();
  const appNames = Object.keys(config.apps ?? {}).filter(
    (name) => name !== "Hephaestus",
  );

  for (let i = 0; i < appNames.length; i++) {
    const app = appNames[i];
    const folderName = app.toLowerCase();
    const folderPath = `/${folderName}`;

    console.log(
      `\n[${app}] Creating folder ${folderPath} (env=${infisicalEnv})...`,
    );
    const folderProc = Bun.spawnSync(
      [
        "infisical",
        "secrets",
        "folders",
        "create",
        "--name",
        folderName,
        "--path",
        "/",
        "--env",
        infisicalEnv,
        "--projectId",
        projectId,
      ],
      { cwd: ROOT_DIR, stdout: "pipe", stderr: "pipe" },
    );

    if (folderProc.exitCode !== 0) {
      const errText = folderProc.stderr.toString();
      if (!errText.toLowerCase().includes("already exists")) {
        console.warn(`[${app}] folder create notice: ${errText.trim()}`);
      }
    }

    const appEnvs = buildAppEnvs(
      app,
      i,
      bunEnv,
      infisicalEnv,
      folderPath,
      projectId,
    );
    const envPairs = Object.entries(appEnvs)
      .filter(([, v]) => v.length > 0)
      .map(([k, v]) => `${k}=${v}`);

    console.log(`[${app}] Setting base envs in ${folderPath}...`);
    const setProc = Bun.spawnSync(
      [
        "infisical",
        "secrets",
        "set",
        "--env",
        infisicalEnv,
        "--path",
        folderPath,
        "--projectId",
        projectId,
        ...envPairs,
      ],
      { cwd: ROOT_DIR, stdout: "inherit", stderr: "inherit" },
    );

    if (setProc.exitCode !== 0) {
      console.error(
        `[${app}] Failed to set base envs (exit ${setProc.exitCode})`,
      );
      process.exit(setProc.exitCode);
    }
  }

  console.log("\nDone setting up Infisical folders and base envs!");
}

await main();
