/**
 * ============================================================================
 * Unified Setup Script (scripts/setup.ts)
 * ============================================================================
 * Runs infrastructure setup scripts (Infisical, MongoDB, RustFS) via
 * interactive TUI or CLI flags.
 *
 * Usage:
 *   bun scripts/setup.ts [flags]
 *   bun run setup [-- flags]
 *
 * Flags:
 *   --tui                  Launch interactive TUI (default when no flags given)
 *   --target <name>        Target to setup: infisical | mongo | rustfs | cloudflared | all
 *   --only <a,b>           Comma-separated list of targets
 *   --all                  Run all setup targets (infisical, mongo, rustfs, cloudflared)
 *   --help, -h             Show this help message
 *
 * Examples:
 *   bun scripts/setup.ts                     # Interactive TUI
 *   bun scripts/setup.ts --target infisical  # Setup Infisical only
 *   bun scripts/setup.ts --all               # Setup Infisical, Mongo, and RustFS
 * ============================================================================
 */

import { resolve } from "node:path"
import { selectMany } from "./lib/tui"

const TARGETS = [
  { id: "infisical", label: "Infisical", script: "lib/setup-infisical.ts", hint: "Secrets & env management" },
  { id: "mongo", label: "MongoDB", script: "lib/setup-mongo.ts", hint: "Database initialization" },
  { id: "rustfs", label: "RustFS", script: "lib/setup-rustfs.ts", hint: "Object storage setup" },
  { id: "cloudflared", label: "Cloudflared", script: "lib/setup-cloudflared.ts", hint: "Cloudflare Tunnel & routes" },
] as const

type TargetId = (typeof TARGETS)[number]["id"]

function printHelp() {
  console.log(`
Unified Setup Script (scripts/setup.ts)

Usage:
  bun scripts/setup.ts [flags]

Flags:
  --tui                  Launch interactive TUI (default when no flags given)
  --target <name>        Target to setup: infisical | mongo | rustfs | all
  --only <a,b>           Comma-separated list of targets
  --all                  Run all setup targets
  --help, -h             Show this help message
`)
}

function parseArgs(argv: string[]) {
  let tui = argv.length === 0
  let all = false
  const selected = new Set<TargetId>()

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    } else if (arg === "--tui") {
      tui = true
    } else if (arg === "--all") {
      all = true
    } else if ((arg === "--target" || arg === "--only") && argv[i + 1]) {
      const val = argv[++i].toLowerCase()
      if (val === "all") all = true
      else {
        for (const part of val.split(",").map((s) => s.trim())) {
          if (TARGETS.some((t) => t.id === part)) selected.add(part as TargetId)
        }
      }
    }
  }

  return { tui, all, selected }
}

async function main() {
  const args = parseArgs(Bun.argv.slice(2))
  let toRun: TargetId[] = []

  if (args.tui) {
    toRun = await selectMany(
      "Select services to setup:",
      TARGETS.map((t) => ({ label: t.label, value: t.id, hint: t.hint }))
    )
  } else if (args.all) {
    toRun = TARGETS.map((t) => t.id)
  } else {
    toRun = Array.from(args.selected)
  }

  if (toRun.length === 0) {
    console.log("No setup targets selected.")
    return
  }

  for (const id of toRun) {
    const target = TARGETS.find((t) => t.id === id)!
    console.log(`\n=== Running ${target.label} setup ===`)
    const proc = Bun.spawnSync(["bun", resolve(import.meta.dir, target.script)], {
      cwd: resolve(import.meta.dir, ".."),
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    })
    if (proc.exitCode !== 0) {
      console.error(`${target.label} setup failed with exit code ${proc.exitCode}`)
      process.exit(proc.exitCode ?? 1)
    }
  }

  console.log("\nSetup complete!")
}

await main()
