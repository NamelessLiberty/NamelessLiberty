/**
 * ============================================================================
 * Docker Compose Script (scripts/compose.ts)
 * ============================================================================
 * Manages Docker Compose services via interactive TUI (with selectable
 * command and option checkboxes) or CLI flags.
 *
 * Usage:
 *   bun scripts/compose.ts [command] [flags]
 *   bun run compose [-- command flags]
 *
 * Commands:
 *   up                     Start containers
 *   down                   Stop and remove containers
 *   build                  Build or rebuild services
 *   restart                Restart services
 *
 * Flags:
 *   --tui                  Launch interactive TUI (default when no args given)
 *   -d, --detach           Run containers in the background (with `up`)
 *   --force, --force-recreate
 *                          Recreate containers even if config hasn't changed
 *   --build                Build images before starting containers
 *   --no-cache             Do not use cache when building the image (with `build`)
 *   --remove-orphans       Remove containers for services not in compose file
 *   --help, -h             Show this help message
 *
 * Examples:
 *   bun scripts/compose.ts                         # Interactive TUI
 *   bun scripts/compose.ts up -d --build           # Detached + build
 *   bun scripts/compose.ts up -d --force --build   # Detached + force + build
 *   bun scripts/compose.ts build --no-cache        # Build without cache
 *   bun scripts/compose.ts down --remove-orphans   # Down + remove orphans
 * ============================================================================
 */

import { resolve } from "node:path"
import { selectMany, selectOne } from "./lib/tui"

type ComposeCommand = "up" | "down" | "build" | "restart"

const ROOT_DIR = resolve(import.meta.dir, "..")

function printHelp() {
  console.log(`
Docker Compose Script (scripts/compose.ts)

Usage:
  bun scripts/compose.ts [command] [flags]

Commands:
  up                     Start containers
  down                   Stop and remove containers
  build                  Build or rebuild services
  restart                Restart services

Flags:
  --tui                  Launch interactive TUI (default when no args given)
  -d, --detach           Run containers in the background (with up)
  --force, --force-recreate
                         Recreate containers even if config hasn't changed
  --build                Build images before starting containers
  --no-cache             Do not use cache when building the image (with build)
  --remove-orphans       Remove containers for services not in compose file
  --help, -h             Show this help message
`)
}

function parseArgs(argv: string[]) {
  let tui = argv.length === 0
  let command: ComposeCommand | null = null
  const flags = new Set<string>()

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      printHelp()
      process.exit(0)
    } else if (arg === "--tui") {
      tui = true
    } else if (arg === "-d" || arg === "--detach") {
      flags.add("-d")
    } else if (arg === "--force" || arg === "--force-recreate") {
      flags.add("--force-recreate")
    } else if (arg === "--build") {
      flags.add("--build")
    } else if (arg === "--no-cache") {
      flags.add("--no-cache")
    } else if (arg === "--remove-orphans") {
      flags.add("--remove-orphans")
    } else if (arg === "up" || arg === "down" || arg === "build" || arg === "restart") {
      command = arg
    }
  }

  return { tui, command, flags }
}

async function main() {
  const args = parseArgs(Bun.argv.slice(2))
  let command: ComposeCommand = args.command ?? "up"
  let selectedFlags = Array.from(args.flags)

  if (args.tui || !args.command) {
    command = await selectOne<ComposeCommand>("Select Docker Compose command:", [
      { label: "up", value: "up", hint: "Start containers" },
      { label: "down", value: "down", hint: "Stop and remove containers" },
      { label: "build", value: "build", hint: "Build service images" },
      { label: "restart", value: "restart", hint: "Restart services" },
    ])

    if (command === "up") {
      selectedFlags = await selectMany(
        "Select options for `docker-compose up`:",
        [
          { label: "-d (detached)", value: "-d", hint: "Run in background" },
          { label: "--force-recreate", value: "--force-recreate", hint: "Recreate containers" },
          { label: "--build", value: "--build", hint: "Build images before starting" },
          { label: "--no-cache", value: "--no-cache", hint: "Do not use cache when building" },
          { label: "--remove-orphans", value: "--remove-orphans", hint: "Remove orphan containers" },
        ],
        new Set(["-d"])
      )
    } else if (command === "build") {
      selectedFlags = await selectMany("Select options for `docker-compose build`:", [{ label: "--no-cache", value: "--no-cache", hint: "Do not use cache when building" }])
    } else if (command === "down") {
      selectedFlags = await selectMany("Select options for `docker-compose down`:", [{ label: "--remove-orphans", value: "--remove-orphans", hint: "Remove orphan containers" }])
    }
  }

  const buildEnv = {
    ...process.env,
    COMPOSE_PARALLEL_LIMIT: process.env.COMPOSE_PARALLEL_LIMIT ?? "2",
  }

  if (command === "up" && selectedFlags.includes("--no-cache")) {
    const buildCmd = ["docker-compose", "build", "--no-cache"]
    console.log(`Running: ${buildCmd.join(" ")}`)
    const buildProc = Bun.spawnSync(buildCmd, {
      cwd: ROOT_DIR,
      env: buildEnv,
      stdout: "inherit",
      stderr: "inherit",
      stdin: "inherit",
    })
    if ((buildProc.exitCode ?? 0) !== 0) {
      process.exit(buildProc.exitCode ?? 1)
    }
    selectedFlags = selectedFlags.filter((f) => f !== "--no-cache" && f !== "--build")
  }

  const cmd = ["docker-compose", command, ...selectedFlags]
  console.log(`Running: ${cmd.join(" ")}`)
  const proc = Bun.spawnSync(cmd, { cwd: ROOT_DIR, env: buildEnv, stdout: "inherit", stderr: "inherit", stdin: "inherit" })
  process.exit(proc.exitCode ?? 0)
}

await main()
