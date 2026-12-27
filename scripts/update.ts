/**
 * ============================================================================
 * Package Update Script (scripts/update.ts)
 * ============================================================================
 * Updates packages in the root repo and/or any selected apps.
 * Supports both interactive TUI mode and non-interactive CLI flags.
 *
 * Usage:
 *   bun scripts/update.ts [flags]
 *   bun run update [-- flags]
 *   bun run update:force [-- flags]
 *
 * Flags:
 *   --tui                Launch interactive TUI (default when no flags given)
 *   --all                Update root and all apps
 *   --root               Include root package.json
 *   --only <a,b>         Comma-separated list of apps to update (e.g. Nyxis,Vex)
 *   --force, -f          Force update dependencies, devDependencies, peerDependencies,
 *                        and optionalDependencies to their latest npm versions
 *                        (skips workspace:*, catalog:, file:, link:, git+, http:)
 *   --dry-run            Show what would be updated without writing or installing
 *   --help, -h           Show this help message
 *
 * Examples:
 *   bun scripts/update.ts                         # Interactive TUI
 *   bun scripts/update.ts --all                   # Update root + all apps
 *   bun scripts/update.ts --only Nyxis,Vex -f     # Force update Nyxis & Vex
 *   bun scripts/update.ts --root --force          # Force update root only
 * ============================================================================
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { askConfirm, selectMany, selectOne } from "./lib/tui"

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean; cwd?: string }>
}

interface PackageJson {
  name?: string
  dependencies?: Record<string, string>
  devDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  [key: string]: unknown
}

const ROOT_DIR = resolve(import.meta.dir, "..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] as const
const SKIP_PREFIXES = ["workspace:", "catalog:", "file:", "link:", "git+", "http:", "https:", "github:"]

function printHelp() {
  console.log(`
Package Update Script (scripts/update.ts)

Usage:
  bun scripts/update.ts [flags]

Flags:
  --tui                Launch interactive TUI (default when no flags given)
  --all                Update root and all apps
  --root               Include root package.json
  --only <a,b>         Comma-separated list of apps to update
  --force, -f          Force update deps, devDeps, peerDeps, optionalDeps to latest
  --dry-run            Preview changes without modifying files or installing
  --help, -h           Show this help message
`)
}

function loadAppDirs(): { name: string; dir: string }[] {
  if (!existsSync(CONFIG_PATH)) return []
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
  return Object.entries(config.apps ?? {})
    .map(([name, entry]) => {
      const cwd = typeof entry === "object" && entry.cwd ? resolve(ROOT_DIR, entry.cwd) : resolve(ROOT_DIR, name)
      return { name, dir: cwd }
    })
    .filter((a) => existsSync(resolve(a.dir, "package.json")))
}

function shouldSkipSpec(spec: string): boolean {
  return SKIP_PREFIXES.some((p) => spec.startsWith(p))
}

function extractPrefix(spec: string): string {
  if (spec.startsWith("^")) return "^"
  if (spec.startsWith("~")) return "~"
  return "^"
}

function extractBaseVersion(spec: string): string | null {
  const cleaned = spec.trim().replace(/^[~^>=<\s]+/, "")
  if (!cleaned || cleaned.includes(" ") || cleaned.includes("||") || cleaned === "latest" || cleaned === "*") {
    return null
  }
  return cleaned
}

const latestCache = new Map<string, string | null>()

async function fetchLatestVersion(pkgName: string): Promise<string | null> {
  if (latestCache.has(pkgName)) return latestCache.get(pkgName) ?? null
  try {
    const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`)
    if (!res.ok) {
      latestCache.set(pkgName, null)
      return null
    }
    const data = (await res.json()) as { version?: string }
    const version = data.version ?? null
    latestCache.set(pkgName, version)
    return version
  } catch {
    latestCache.set(pkgName, null)
    return null
  }
}

async function forceUpdatePackageJson(pkgPath: string, dryRun: boolean): Promise<number> {
  const raw = readFileSync(pkgPath, "utf-8").replace(/^\uFEFF/, "")
  const pkg = JSON.parse(raw) as PackageJson
  let updatedCount = 0

  for (const field of DEP_FIELDS) {
    const deps = pkg[field]
    if (!deps) continue

    for (const [name, currentSpec] of Object.entries(deps)) {
      if (shouldSkipSpec(currentSpec)) continue
      const latest = await fetchLatestVersion(name)
      if (!latest) continue
      const currentVersion = extractBaseVersion(currentSpec)
      if (currentVersion && Bun.semver.order(latest, currentVersion) < 0) {
        console.log(`  [skip] [${field}] ${name}: current ${currentSpec} is newer than latest ${latest}`)
        continue
      }
      const nextSpec = `${extractPrefix(currentSpec)}${latest}`
      if (nextSpec !== currentSpec) {
        console.log(`  [${field}] ${name}: ${currentSpec} -> ${nextSpec}`)
        deps[name] = nextSpec
        updatedCount++
      }
    }
  }

  if (updatedCount > 0 && !dryRun) {
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf-8")
  }
  return updatedCount
}

function runBunUpdate(dir: string, dryRun: boolean): boolean {
  // Never pass `--latest` to `bun update`: it ignores semver order and downgrades
  // prerelease packages (e.g. elysia 2.0.0-rc.x -> 1.4.x). Force upgrades are
  // handled by `forceUpdatePackageJson` above using `Bun.semver.order`.
  const args = ["bun", "update"]
  if (dryRun) args.push("--dry-run")
  const proc = Bun.spawnSync(args, { cwd: dir, stdout: "inherit", stderr: "inherit", stdin: "inherit" })
  return proc.exitCode === 0
}

function parseArgs(argv: string[]) {
  let tui = argv.length === 0
  let all = false
  let includeRoot = false
  let force = false
  let dryRun = false
  let only: Set<string> | null = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    } else if (arg === "--tui") {
      tui = true
    } else if (arg === "--all") {
      all = true
    } else if (arg === "--root") {
      includeRoot = true
    } else if (arg === "--force" || arg === "-f") {
      force = true
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--only" && argv[i + 1]) {
      only = new Set(
        argv[++i]
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    } else if (arg.startsWith("--only=")) {
      only = new Set(
        arg
          .slice(7)
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    }
  }

  return { tui, all, includeRoot, force, dryRun, only }
}

async function main() {
  const args = parseArgs(Bun.argv.slice(2))
  const apps = loadAppDirs()
  let targets: { name: string; dir: string }[] = []
  let force = args.force
  const dryRun = args.dryRun

  if (args.tui) {
    const mode = await selectOne<"normal" | "force">("Select update mode:", [
      { label: "Standard update", value: "normal", hint: "Update within semver ranges (bun update)" },
      { label: "Force update", value: "force", hint: "Update deps, devDeps, peerDeps to latest" },
    ])
    force = mode === "force"

    const allOptions = [{ label: "Root (NamelessLiberty)", value: "__root__", hint: "root package.json" }, ...apps.map((a) => ({ label: a.name, value: a.name }))]
    const chosen = await selectMany("Select targets to update:", allOptions, new Set(["__root__"]))
    if (chosen.length === 0) {
      console.log("Nothing selected.")
      return
    }
    if (chosen.includes("__root__")) targets.push({ name: "Root", dir: ROOT_DIR })
    for (const app of apps) {
      if (chosen.includes(app.name)) targets.push(app)
    }
    if (!askConfirm(`Proceed with ${force ? "FORCE " : ""}update on ${targets.map((t) => t.name).join(", ")}?`, true)) {
      console.log("Cancelled.")
      return
    }
  } else {
    if (args.all) {
      targets = [{ name: "Root", dir: ROOT_DIR }, ...apps]
    } else {
      if (args.includeRoot) targets.push({ name: "Root", dir: ROOT_DIR })
      if (args.only) {
        for (const app of apps) {
          if (args.only.has(app.name.toLowerCase())) targets.push(app)
        }
      }
      if (targets.length === 0) {
        targets = [{ name: "Root", dir: ROOT_DIR }, ...apps]
      }
    }
  }

  for (const target of targets) {
    console.log(`\n=== Updating ${target.name} (${force ? "force" : "standard"}${dryRun ? ", dry-run" : ""}) ===`)
    const pkgPath = resolve(target.dir, "package.json")
    if (force) {
      const count = await forceUpdatePackageJson(pkgPath, dryRun)
      if (count === 0) console.log("  All dependencies already at latest.")
    }
    if (!runBunUpdate(target.dir, dryRun)) {
      console.error(`Failed to update ${target.name}`)
      process.exit(1)
    }
  }

  console.log("\nAll selected targets updated!")
}

await main()
