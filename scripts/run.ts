import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type AppEntryConfig =
  | boolean
  | {
      enabled: boolean;
      infisical?: string | false | null;
      cwd?: string;
    };

export interface NamelessLibertyConfig {
  apps?: Record<string, AppEntryConfig>;
}

interface NormalizedApp {
  name: string;
  enabled: boolean;
  infisical: string | null;
  cwd: string;
}

const ROOT_DIR = resolve(import.meta.dir, "..");
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json");

function normalizeApp(name: string, entry: AppEntryConfig): NormalizedApp {
  if (typeof entry === "boolean") {
    return {
      name,
      enabled: entry,
      infisical: null,
      cwd: resolve(ROOT_DIR, name),
    };
  }
  const infisical =
    typeof entry.infisical === "string" && entry.infisical.trim().length > 0
      ? entry.infisical.trim()
      : null;
  const cwd = entry.cwd
    ? resolve(ROOT_DIR, entry.cwd)
    : resolve(ROOT_DIR, name);
  return { name, enabled: entry.enabled === true, infisical, cwd };
}

function loadConfig(): NamelessLibertyConfig {
  if (!existsSync(CONFIG_PATH)) {
    console.error(`Missing config file: ${CONFIG_PATH}`);
    process.exit(1);
  }
  return JSON.parse(
    readFileSync(CONFIG_PATH, "utf-8"),
  ) as NamelessLibertyConfig;
}

function hasScript(appDir: string, task: string): boolean {
  const pkgPath = resolve(appDir, "package.json");
  if (!existsSync(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      scripts?: Record<string, string>;
    };
    return Boolean(pkg.scripts?.[task]);
  } catch {
    return false;
  }
}

function parseCliArgs(argv: string[]): {
  task: string;
  only: Set<string> | null;
  extraArgs: string[];
} {
  const args = argv[0] === "--" ? argv.slice(1) : argv;
  let task = "dev";
  let only: Set<string> | null = null;
  const extraArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (i === 0 && !arg.startsWith("-")) {
      task = arg;
      continue;
    }
    if (arg === "--only" && args[i + 1]) {
      only = new Set(
        args[++i]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    if (arg.startsWith("--only=")) {
      only = new Set(
        arg
          .slice(7)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      continue;
    }
    extraArgs.push(arg);
  }

  return { task, only, extraArgs };
}

async function main() {
  const { task, only, extraArgs } = parseCliArgs(Bun.argv.slice(2));
  const config = loadConfig();
  const entries = Object.entries(config.apps ?? {}).map(([name, entry]) =>
    normalizeApp(name, entry),
  );

  const enabled = entries.filter((app) => {
    if (only) return only.has(app.name);
    return app.enabled;
  });

  if (enabled.length === 0) {
    console.log("No enabled apps found in namelessliberty.json.");
    process.exit(0);
  }

  const runnable: NormalizedApp[] = [];
  for (const app of enabled) {
    if (!existsSync(app.cwd)) {
      console.warn(`[${app.name}] skipped (directory not found: ${app.cwd})`);
      continue;
    }
    if (!hasScript(app.cwd, task)) {
      console.warn(
        `[${app.name}] skipped (no "${task}" script in package.json)`,
      );
      continue;
    }
    runnable.push(app);
  }

  if (runnable.length === 0) {
    console.log(`No enabled apps have a "${task}" script.`);
    process.exit(0);
  }

  console.log(
    `Running "${task}" for: ${runnable.map((a) => a.name).join(", ")}`,
  );

  const procs = runnable.map((app) => {
    const bunArgs = ["bun", "run", task, ...extraArgs];
    const cmd = app.infisical
      ? ["infisical", "run", `--env=${app.infisical}`, "--", ...bunArgs]
      : bunArgs;

    return {
      name: app.name,
      proc: Bun.spawn(cmd, {
        cwd: app.cwd,
        stdout: "inherit",
        stderr: "inherit",
        stdin: "inherit",
      }),
    };
  });

  const shutdown = () => {
    for (const { proc } of procs) {
      proc.kill();
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const results = await Promise.all(
    procs.map(async ({ name, proc }) => ({
      name,
      code: await proc.exited,
    })),
  );

  const failed = results.filter((r) => r.code !== 0);
  if (failed.length > 0) {
    console.error(
      `Failed (${task}): ${failed.map((f) => `${f.name} (exit ${f.code})`).join(", ")}`,
    );
    process.exit(1);
  }
}

await main();
