/**
 * ============================================================================
 * TUI Helpers (scripts/lib/tui.ts)
 * ============================================================================
 * Lightweight, zero-dependency terminal UI helpers for NamelessLiberty scripts.
 * Supports arrow-key navigation, multi-select checkboxes, text input, and
 * yes/no confirmations, with automatic fallback when stdin is not a TTY.
 *
 * Exports:
 *   - selectOne(title, options)              Single-choice menu
 *   - selectMany(title, options, defaults)   Multi-choice checkbox menu
 *   - askText(question, defaultValue)        Text prompt with optional default
 *   - askConfirm(question, defaultYes)       Yes/No confirmation prompt
 * ============================================================================
 */

export interface TuiOption<T = string> {
  label: string
  value: T
  hint?: string
}

const ANSI = {
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clearLine: "\x1b[2K",
  up: (n: number) => (n > 0 ? `\x1b[${n}A` : ""),
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
}

function readKey(): Promise<string> {
  return new Promise((resolve) => {
    const onData = (buf: Buffer) => {
      process.stdin.removeListener("data", onData)
      resolve(buf.toString("utf8"))
    }
    process.stdin.once("data", onData)
  })
}

export async function selectOne<T = string>(title: string, options: TuiOption<T>[]): Promise<T> {
  if (options.length === 0) throw new Error("selectOne requires at least one option")

  if (!process.stdin.isTTY) {
    console.log(`\n${title}`)
    options.forEach((opt, i) => console.log(`  ${i + 1}. ${opt.label}${opt.hint ? ` (${opt.hint})` : ""}`))
    const raw = prompt("Select number:", "1")?.trim() ?? "1"
    const idx = Math.max(0, Math.min(options.length - 1, (Number(raw) || 1) - 1))
    return options[idx].value
  }

  let cursor = 0
  const render = (first = false) => {
    if (!first) process.stdout.write(ANSI.up(options.length + 1))
    process.stdout.write(`${ANSI.clearLine}${ANSI.bold(title)} ${ANSI.dim("(↑/↓, Enter)")}\n`)
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]
      const active = i === cursor
      const pointer = active ? ANSI.cyan("❯") : " "
      const label = active ? ANSI.cyan(opt.label) : opt.label
      const hint = opt.hint ? ANSI.dim(` — ${opt.hint}`) : ""
      process.stdout.write(`${ANSI.clearLine}  ${pointer} ${label}${hint}\n`)
    }
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdout.write(ANSI.hideCursor)
  render(true)

  try {
    while (true) {
      const key = await readKey()
      if (key === "\x03") {
        process.stdout.write(ANSI.showCursor + "\n")
        process.exit(130)
      }
      if (key === "\r" || key === "\n") {
        return options[cursor].value
      }
      if (key === "\x1b[A" || key === "k") {
        cursor = (cursor - 1 + options.length) % options.length
        render()
      } else if (key === "\x1b[B" || key === "j") {
        cursor = (cursor + 1) % options.length
        render()
      }
    }
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write(ANSI.showCursor)
  }
}

export async function selectMany<T = string>(title: string, options: TuiOption<T>[], defaultSelected: Set<T> = new Set()): Promise<T[]> {
  if (options.length === 0) return []

  if (!process.stdin.isTTY) {
    console.log(`\n${title}`)
    options.forEach((opt, i) => console.log(`  ${i + 1}. ${opt.label}${opt.hint ? ` (${opt.hint})` : ""}`))
    const raw = prompt("Enter comma-separated numbers or 'all':", "all")?.trim() ?? "all"
    if (raw.toLowerCase() === "all") return options.map((o) => o.value)
    if (raw.toLowerCase() === "none" || raw === "") return []
    return raw
      .split(",")
      .map((s) => options[Number(s.trim()) - 1]?.value)
      .filter((v): v is T => v !== undefined)
  }

  let cursor = 0
  const selected = new Set<number>()
  options.forEach((o, i) => {
    if (defaultSelected.has(o.value)) selected.add(i)
  })

  const render = (first = false) => {
    if (!first) process.stdout.write(ANSI.up(options.length + 1))
    process.stdout.write(`${ANSI.clearLine}${ANSI.bold(title)} ${ANSI.dim("(↑/↓, Space toggle, a all, Enter confirm)")}\n`)
    for (let i = 0; i < options.length; i++) {
      const opt = options[i]
      const active = i === cursor
      const checked = selected.has(i)
      const pointer = active ? ANSI.cyan("❯") : " "
      const box = checked ? ANSI.green("[x]") : ANSI.dim("[ ]")
      const label = active ? ANSI.cyan(opt.label) : opt.label
      const hint = opt.hint ? ANSI.dim(` — ${opt.hint}`) : ""
      process.stdout.write(`${ANSI.clearLine}  ${pointer} ${box} ${label}${hint}\n`)
    }
  }

  process.stdin.setRawMode(true)
  process.stdin.resume()
  process.stdout.write(ANSI.hideCursor)
  render(true)

  try {
    while (true) {
      const key = await readKey()
      if (key === "\x03") {
        process.stdout.write(ANSI.showCursor + "\n")
        process.exit(130)
      }
      if (key === "\r" || key === "\n") {
        return options.filter((_, i) => selected.has(i)).map((o) => o.value)
      }
      if (key === " ") {
        if (selected.has(cursor)) selected.delete(cursor)
        else selected.add(cursor)
        render()
      } else if (key === "a" || key === "A") {
        if (selected.size === options.length) selected.clear()
        else options.forEach((_, i) => selected.add(i))
        render()
      } else if (key === "\x1b[A" || key === "k") {
        cursor = (cursor - 1 + options.length) % options.length
        render()
      } else if (key === "\x1b[B" || key === "j") {
        cursor = (cursor + 1) % options.length
        render()
      }
    }
  } finally {
    process.stdin.setRawMode(false)
    process.stdin.pause()
    process.stdout.write(ANSI.showCursor)
  }
}

export function askText(question: string, defaultValue = ""): string {
  const ans = prompt(question, defaultValue)?.trim()
  return ans && ans.length > 0 ? ans : defaultValue
}

export function askConfirm(question: string, defaultYes = true): boolean {
  const suffix = defaultYes ? "(Y/n)" : "(y/N)"
  const ans = prompt(`${question} ${suffix}:`, defaultYes ? "y" : "n")
    ?.trim()
    .toLowerCase()
  if (!ans) return defaultYes
  return ans === "y" || ans === "yes"
}
