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

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { relative, resolve } from "node:path"
import { askConfirm, selectMany, selectOne } from "./lib/tui"

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean; cwd?: string }>
}

interface PackageJson {
  name?: string
  workspaces?: string[] | { packages?: string[] }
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
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", ".output", ".wxt", "dist", "build", ".turbo", "coverage", ".cache"])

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

function normalizePathKey(p: string): string {
  const resolved = resolve(p)
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

function formatRelativePath(p: string): string {
  return relative(ROOT_DIR, p).replace(/\\/g, "/") || "package.json"
}

function loadWorkspaceMatchers(): Bun.Glob[] {
  const rootPkgPath = resolve(ROOT_DIR, "package.json")
  if (!existsSync(rootPkgPath)) return []
  const rootPkg = JSON.parse(readFileSync(rootPkgPath, "utf-8").replace(/^\uFEFF/, "")) as PackageJson
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : (rootPkg.workspaces?.packages ?? [])
  return patterns.filter((p) => !p.startsWith("!")).map((p) => new Bun.Glob(p))
}

function isInRootWorkspace(pkgDir: string, matchers: Bun.Glob[]): boolean {
  const rel = relative(ROOT_DIR, pkgDir).replace(/\\/g, "/")
  if (rel === "") return true
  if (rel.startsWith("..")) return false
  return matchers.some((matcher) => matcher.match(rel))
}

function findPackageJsons(rootDir: string, excludeDirKeys = new Set<string>()): string[] {
  const results: string[] = []

  function walk(dir: string) {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        const childDir = resolve(dir, entry.name)
        if (excludeDirKeys.has(normalizePathKey(childDir))) continue
        walk(childDir)
      } else if (entry.isFile() && entry.name === "package.json") {
        results.push(resolve(dir, entry.name))
      }
    }
  }

  walk(rootDir)
  const rootPkgKey = normalizePathKey(resolve(rootDir, "package.json"))
  return results.sort((a, b) => {
    const aIsRoot = normalizePathKey(a) === rootPkgKey
    const bIsRoot = normalizePathKey(b) === rootPkgKey
    if (aIsRoot !== bIsRoot) return aIsRoot ? -1 : 1
    return a.localeCompare(b)
  })
}

function shouldSkipSpec(spec: string, field: (typeof DEP_FIELDS)[number]): boolean {
  const trimmed = spec.trim()
  if (SKIP_PREFIXES.some((p) => trimmed.startsWith(p))) return true
  if (!trimmed || trimmed === "*" || trimmed === "latest") return true
  if (trimmed.includes("||") || trimmed.includes(" - ")) return true
  if (field === "peerDependencies" && /^[<>]=?/.test(trimmed)) return true
  return false
}

function extractPrefix(spec: string): string {
  const trimmed = spec.trim()
  if (trimmed.startsWith("^")) return "^"
  if (trimmed.startsWith("~")) return "~"
  return ""
}

function extractBaseVersion(spec: string): string | null {
  const cleaned = spec.trim().replace(/^[~^>=<\s]+/, "")
  if (!cleaned || cleaned.includes(" ") || cleaned.includes("||") || cleaned === "latest" || cleaned === "*") {
    return null
  }
  // Bun.semver.order treats partial versions like "19" or "19.3" as newer than "19.3.4".
  if (/^\d+$/.test(cleaned)) return `${cleaned}.0.0`
  if (/^\d+\.\d+$/.test(cleaned)) return `${cleaned}.0`
  const xMajor = cleaned.match(/^(\d+)\.[xX*](\.[xX*])?$/)
  if (xMajor) return `${xMajor[1]}.0.0`
  const xMinor = cleaned.match(/^(\d+\.\d+)\.[xX*]$/)
  if (xMinor) return `${xMinor[1]}.0`
  return cleaned
}

const latestCache = new Map<string, Promise<string | null>>()

function fetchLatestVersion(pkgName: string): Promise<string | null> {
  const cached = latestCache.get(pkgName)
  if (cached) return cached
  const promise = (async () => {
    try {
      const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(pkgName)}/latest`)
      if (!res.ok) return null
      const data = (await res.json()) as { version?: string }
      return data.version ?? null
    } catch {
      return null
    }
  })()
  latestCache.set(pkgName, promise)
  return promise
}

async function forceUpdatePackageJson(pkgPath: string, dryRun: boolean): Promise<{ updated: number; skipped: number }> {
  const raw = readFileSync(pkgPath, "utf-8").replace(/^\uFEFF/, "")
  const pkg = JSON.parse(raw) as PackageJson
  const candidates: { field: (typeof DEP_FIELDS)[number]; name: string; currentSpec: string }[] = []

  for (const field of DEP_FIELDS) {
    const deps = pkg[field]
    if (!deps) continue
    for (const [name, currentSpec] of Object.entries(deps)) {
      if (shouldSkipSpec(currentSpec, field)) continue
      candidates.push({ field, name, currentSpec })
    }
  }

  const uniqueNames = [...new Set(candidates.map((c) => c.name))]
  const resolved = new Map(await Promise.all(uniqueNames.map(async (name) => [name, await fetchLatestVersion(name)] as const)))

  const logs: string[] = []
  let updatedCount = 0
  let skippedCount = 0

  for (const { field, name, currentSpec } of candidates) {
    const latest = resolved.get(name) ?? null
    if (!latest) continue
    const currentVersion = extractBaseVersion(currentSpec)
    if (currentVersion && Bun.semver.order(latest, currentVersion) < 0) {
      logs.push(`    [skip] [${field}] ${name}: current ${currentSpec} is newer than latest ${latest}`)
      skippedCount++
      continue
    }
    const nextSpec = `${extractPrefix(currentSpec)}${latest}`
    if (nextSpec !== currentSpec) {
      logs.push(`    [${field}] ${name}: ${currentSpec} -> ${nextSpec}`)
      const deps = pkg[field]
      if (deps) deps[name] = nextSpec
      updatedCount++
    }
  }

  if (logs.length > 0) {
    console.log(`  ${formatRelativePath(pkgPath)}`)
    for (const line of logs) console.log(line)
  }

  if (updatedCount > 0 && !dryRun) {
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf-8")
  }
  return { updated: updatedCount, skipped: skippedCount }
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

  const appDirKeys = new Set(apps.map((a) => normalizePathKey(a.dir)))
  const rootDirKey = normalizePathKey(ROOT_DIR)
  const workspaceMatchers = loadWorkspaceMatchers()
  const seenPkgKeys = new Set<string>()
  const standaloneBunUpdateDirs = new Set<string>()
  let shouldRunRootBunUpdate = false

  for (const target of targets) {
    const isRoot = normalizePathKey(target.dir) === rootDirKey
    const pkgPaths = findPackageJsons(target.dir, isRoot ? appDirKeys : undefined).filter((p) => {
      const key = normalizePathKey(p)
      if (seenPkgKeys.has(key)) return false
      seenPkgKeys.add(key)
      return true
    })

    console.log(`\n=== Updating ${target.name} (${force ? "force" : "standard"}${dryRun ? ", dry-run" : ""}, ${pkgPaths.length} package.json) ===`)
    let targetUpdated = 0
    for (const pkgPath of pkgPaths) {
      const pkgDir = resolve(pkgPath, "..")
      if (isInRootWorkspace(pkgDir, workspaceMatchers)) {
        shouldRunRootBunUpdate = true
      } else if (existsSync(resolve(pkgDir, "bun.lock")) || existsSync(resolve(pkgDir, "bun.lockb"))) {
        standaloneBunUpdateDirs.add(pkgDir)
      }

      if (force) {
        const { updated } = await forceUpdatePackageJson(pkgPath, dryRun)
        targetUpdated += updated
      }
    }
    if (force && targetUpdated === 0) {
      console.log("  All dependencies already at latest.")
    }
  }

  if (shouldRunRootBunUpdate) {
    console.log(`\n=== Running bun update in Root${dryRun ? " (dry-run)" : ""} ===`)
    if (!runBunUpdate(ROOT_DIR, dryRun)) {
      console.error("Failed to run bun update in Root")
      process.exit(1)
    }
  }

  for (const dir of standaloneBunUpdateDirs) {
    const label = formatRelativePath(resolve(dir, "package.json"))
    console.log(`\n=== Running bun update for ${label}${dryRun ? " (dry-run)" : ""} ===`)
    if (!runBunUpdate(dir, dryRun)) {
      console.error(`Failed to run bun update in ${dir}`)
      process.exit(1)
    }
  }

  console.log("\nAll selected targets updated!")
}

await main()
