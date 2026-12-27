/**
 * ============================================================================
 * Git Commit & Push Script (scripts/git.ts)
 * ============================================================================
 * Commits selected submodule apps—each with its own commit message—and
 * optionally pushes them (and the root repository pointers) right away.
 * Supports both interactive TUI mode and non-interactive CLI flags.
 *
 * Usage:
 *   bun scripts/git.ts [flags]
 *   bun run git [-- flags]
 *   bun run push:all [-- flags]
 *
 * Flags:
 *   --tui                  Launch interactive TUI (default when no flags given)
 *   --all                  Select all submodules with changes or unpushed commits
 *   --only <a,b>           Comma-separated list of apps to commit/push
 *   --apps <a,b>           Alias for --only
 *   --message, -m <msg>    Default commit message for selected apps
 *   --messages <map>       Per-app messages, e.g. "Nyxis=feat: x;Vex=fix: y"
 *   --push, -p             Push right away after committing
 *   --no-push              Commit only, do not push
 *   --root                 Also commit & push root repo changes/pointers
 *   --root-message <msg>   Commit message for root repo
 *   --help, -h             Show this help message
 *
 * Examples:
 *   bun scripts/git.ts                                    # Interactive TUI
 *   bun scripts/git.ts --all -m "chore: update deps" -p   # Commit & push all
 *   bun scripts/git.ts --only Nyxis,Vex --push            # Prompt/commit Nyxis & Vex and push
 *   bun scripts/git.ts --only Nyxis -m "feat: add auth"   # Commit Nyxis only, no push
 * ============================================================================
 */

import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { askConfirm, askText, selectMany } from "./lib/tui"

interface RootConfig {
  apps?: Record<string, boolean | { enabled: boolean; cwd?: string }>
}

interface SubmoduleStatus {
  name: string
  dir: string
  dirty: boolean
  ahead: number
}

const ROOT_DIR = resolve(import.meta.dir, "..")
const CONFIG_PATH = resolve(ROOT_DIR, "namelessliberty.json")

function printHelp() {
  console.log(`
Git Commit & Push Script (scripts/git.ts)

Usage:
  bun scripts/git.ts [flags]

Flags:
  --tui                  Launch interactive TUI (default when no flags given)
  --all                  Select all submodules with changes or unpushed commits
  --only <a,b>           Comma-separated list of apps to commit/push
  --apps <a,b>           Alias for --only
  --message, -m <msg>    Default commit message for selected apps
  --messages <map>       Per-app messages, e.g. "Nyxis=feat: x;Vex=fix: y"
  --push, -p             Push right away after committing
  --no-push              Commit only, do not push
  --root                 Also commit & push root repo changes/pointers
  --root-message <msg>   Commit message for root repo
  --help, -h             Show this help message
`)
}

function gitOut(cwd: string, args: string[]): { ok: boolean; out: string; err: string } {
  const proc = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return {
    ok: proc.exitCode === 0,
    out: proc.stdout.toString().trim(),
    err: proc.stderr.toString().trim(),
  }
}

function gitInherit(cwd: string, args: string[]): number {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    stdin: "inherit",
  })
  return proc.exitCode ?? 1
}

function scanSubmodules(): SubmoduleStatus[] {
  if (!existsSync(CONFIG_PATH)) {
    console.error("Missing namelessliberty.json")
    process.exit(1)
  }
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf-8")) as RootConfig
  const results: SubmoduleStatus[] = []

  for (const [name, entry] of Object.entries(config.apps ?? {})) {
    const dir = typeof entry === "object" && entry.cwd ? resolve(ROOT_DIR, entry.cwd) : resolve(ROOT_DIR, name)
    if (!existsSync(resolve(dir, ".git"))) continue
    const status = gitOut(dir, ["status", "--porcelain"])
    const aheadRes = gitOut(dir, ["rev-list", "@{u}..HEAD", "--count"])
    const dirty = status.out.length > 0
    const ahead = aheadRes.ok ? Number(aheadRes.out) || 0 : 0
    if (dirty || ahead > 0) {
      results.push({ name, dir, dirty, ahead })
    }
  }
  return results
}

function parseMessagesMap(raw: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const pair of raw.split(";")) {
    const idx = pair.indexOf("=")
    if (idx > 0) {
      const key = pair.slice(0, idx).trim().toLowerCase()
      const val = pair.slice(idx + 1).trim()
      if (key && val) map.set(key, val)
    }
  }
  return map
}

function parseArgs(argv: string[]) {
  let tui = argv.length === 0
  let all = false
  let only: Set<string> | null = null
  let defaultMessage = "chore: update app"
  let messagesMap = new Map<string, string>()
  let push: boolean | null = null
  let includeRoot = false
  let rootMessage = "chore: update submodule pointers"

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    } else if (arg === "--tui") {
      tui = true
    } else if (arg === "--all") {
      all = true
    } else if ((arg === "--only" || arg === "--apps") && argv[i + 1]) {
      only = new Set(
        argv[++i]
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    } else if (arg.startsWith("--only=") || arg.startsWith("--apps=")) {
      const val = arg.slice(arg.indexOf("=") + 1)
      only = new Set(
        val
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean)
      )
    } else if ((arg === "--message" || arg === "-m") && argv[i + 1]) {
      defaultMessage = argv[++i]
    } else if (arg === "--messages" && argv[i + 1]) {
      messagesMap = parseMessagesMap(argv[++i])
    } else if (arg === "--push" || arg === "-p") {
      push = true
    } else if (arg === "--no-push") {
      push = false
    } else if (arg === "--root") {
      includeRoot = true
    } else if (arg === "--root-message" && argv[i + 1]) {
      rootMessage = argv[++i]
    }
  }

  return { tui, all, only, defaultMessage, messagesMap, push, includeRoot, rootMessage }
}

async function main() {
  const args = parseArgs(Bun.argv.slice(2))
  const pending = scanSubmodules()

  if (pending.length === 0) {
    console.log("All submodules are clean and up to date with their remotes.")
  } else {
    let chosen: SubmoduleStatus[] = []
    if (args.tui) {
      const selectedNames = await selectMany(
        "Select submodules to commit/push:",
        pending.map((p) => ({
          label: p.name,
          value: p.name,
          hint: [p.dirty ? "uncommitted changes" : null, p.ahead > 0 ? `${p.ahead} unpushed` : null].filter(Boolean).join(", "),
        })),
        new Set(pending.map((p) => p.name))
      )
      chosen = pending.filter((p) => selectedNames.includes(p.name))
    } else if (args.all) {
      chosen = pending
    } else if (args.only) {
      chosen = pending.filter((p) => args.only!.has(p.name.toLowerCase()))
    }

    if (chosen.length > 0) {
      const perAppMessages = new Map<string, string>()
      for (const item of chosen) {
        if (!item.dirty) continue
        const preset = args.messagesMap.get(item.name.toLowerCase())
        if (preset) {
          perAppMessages.set(item.name, preset)
        } else if (args.tui) {
          perAppMessages.set(item.name, askText(`Commit message for ${item.name}:`, args.defaultMessage))
        } else {
          perAppMessages.set(item.name, args.defaultMessage)
        }
      }

      const shouldPush = args.push !== null ? args.push : args.tui ? askConfirm("Push selected apps right away?", true) : false

      for (const item of chosen) {
        console.log(`\n=== ${item.name} ===`)
        if (item.dirty) {
          if (gitInherit(item.dir, ["add", "-A"]) !== 0) process.exit(1)
          const diffCheck = gitOut(item.dir, ["diff", "--cached", "--quiet"])
          if (!diffCheck.ok) {
            const msg = perAppMessages.get(item.name) ?? args.defaultMessage
            if (gitInherit(item.dir, ["commit", "-m", msg]) !== 0) process.exit(1)
          }
        }
        if (shouldPush) {
          if (gitInherit(item.dir, ["push"]) !== 0) {
            console.error(`Failed to push ${item.name}`)
            process.exit(1)
          }
        }
      }
    }
  }

  const rootStatus = gitOut(ROOT_DIR, ["status", "--porcelain"])
  const rootAheadRes = gitOut(ROOT_DIR, ["rev-list", "@{u}..HEAD", "--count"])
  const rootAhead = rootAheadRes.ok ? Number(rootAheadRes.out) || 0 : 0

  if (rootStatus.out.length > 0 || rootAhead > 0) {
    const doRoot = args.includeRoot || (args.tui && askConfirm("\nRoot repo (NamelessLiberty) has updated pointers/changes. Commit & push root?", true))
    if (doRoot) {
      if (rootStatus.out.length > 0) {
        const msg = args.tui ? askText("Root commit message:", args.rootMessage) : args.rootMessage
        if (gitInherit(ROOT_DIR, ["add", "."]) !== 0) process.exit(1)
        const diffCheck = gitOut(ROOT_DIR, ["diff", "--cached", "--quiet"])
        if (!diffCheck.ok) {
          if (gitInherit(ROOT_DIR, ["commit", "-m", msg]) !== 0) process.exit(1)
        }
      }
      if (args.push !== false) {
        if (gitInherit(ROOT_DIR, ["push"]) !== 0) process.exit(1)
      }
    }
  } else {
    console.log("\nRoot repo (NamelessLiberty) is clean and up to date.")
  }

  console.log("\nDone!")
}

await main()
