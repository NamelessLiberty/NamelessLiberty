/**
 * Multi-package i18n Integrity Checker & Cleaner for NamelessLiberty.
 * Validates EVERY package/app's own `locales/` folder independently:
 *   - Hephaestus/locales   (namespace: hephaestus)
 *   - Eleuthia/Lib/locales (namespace: eleuthia)
 *   - Akaromi..Vex/Lib/locales (namespace: <appId>)
 *
 * Checks per package:
 *  1. Invalid / malformed JSON files
 *  2. Duplicate JSON keys (parsed from raw text, since JSON.parse swallows dupes)
 *  3. Missing keys in every locale relative to `en.json`
 *  4. Extra / orphaned keys not present in `en.json`
 *  5. Empty string values
 *  6. Interpolation placeholder mismatches (`{count}`, `{column}`, etc.)
 *  7. Unused keys defined in `en.json` but never referenced in source files
 *     (scans `Lib/src`, `Next/src`, `Extensions/<ext>/src`, and cross-app `th()` calls for Hephaestus)
 *  8. Missing code references (`t("foo.bar")` / `th("foo.bar")` not found in `en.json`)
 *
 * Usage:
 *   bun scripts/check-i18n.ts [options]
 *   (Value flags accept either `--flag value` or `--flag=value`.)
 *
 * Output options:
 *   -d, --detailed, -v, --verbose
 *       Show full breakdown per package: exact files and keys for invalid JSON,
 *       duplicate keys, missing translations (with `en.json` preview), extra/orphaned
 *       keys, empty values, placeholder mismatches, missing code refs, and unused keys.
 *   --only <types>
 *       Comma-separated (or repeatable) issue categories to show in `--detailed` mode.
 *       Canonical values: `invalid`, `dup`, `missing`, `extra`, `empty`, `placeholder`, `refs`, `unused`.
 *       Aliases:
 *         - `invalid`: `json`
 *         - `dup`: `dups`, `duplicate`, `duplicates`
 *         - `missing`: `miss`, `missing-keys`
 *         - `extra`: `orphan`, `orphaned`, `extra-keys`
 *         - `empty`: `empty-values`
 *         - `placeholder`: `placeholders`, `ph`
 *         - `refs`: `ref`, `code-refs`, `missing-refs`
 *         - `unused`: `unused-keys`
 *   --limit <n>
 *       Positive integer capping the number of files/items printed per section in `--detailed`
 *       and cleanup reports (default: unlimited).
 *   -q, --quiet
 *       Only print packages that have blocking issues (or unused keys in `--detailed` mode).
 *   --json
 *       Emit machine-readable JSON (`{ packages, totals, hasError }` plus `{ dryRun, actions }`
 *       when any fix/cleanup flag is used).
 *   --no-color
 *       Disable ANSI color output (also disabled automatically when `NO_COLOR` is set,
 *       stdout is not a TTY, or `--json` is used).
 *
 * Filtering options:
 *   --pkg, --package <names>
 *       Comma-separated (or repeatable) package names to check/modify, case-insensitive
 *       (e.g. `Hephaestus`, `Eleuthia`, `Akaromi`, ...).
 *   --locale, --locales <codes>
 *       Comma-separated (or repeatable) locale codes to check/modify, with or without `.json`
 *       (e.g. `fr,de` or `fr.json`). Note: `--remove-unused` always updates every locale
 *       file in the selected package(s) to keep them in sync with `en.json`.
 *
 * Validation options:
 *   --strict-unused
 *       Treat unused keys as blocking errors (exit code `1`).
 *
 * Fix / cleanup options:
 *   --remove-unused
 *       Remove unused keys from `en.json` and all locale files in selected package(s),
 *       pruning empty nested parent objects. Re-checks files after writing.
 *   --remove-extra
 *       Remove extra/orphaned keys not present in `en.json` from non-`en.json` locale files,
 *       pruning empty nested parent objects.
 *   --remove-duplicates
 *       Rewrite JSON files containing duplicate keys (keeps the last value, matching `JSON.parse`).
 *   --sort-keys
 *       Reorder keys in non-`en.json` locale files to match `en.json` key order.
 *   --dry-run
 *       Preview changes from any fix/cleanup flag without writing files to disk.
 *
 * General options:
 *   -h, --help
 *       Show CLI usage, options, and examples, then exit `0`.
 *
 * Environment variables:
 *   NO_COLOR
 *       When set to any truthy value, disables ANSI color output.
 *
 * Exit codes:
 *   0   No blocking errors (or `--help`).
 *   1   Invalid CLI arguments, or remaining invalid JSON, duplicate keys, missing keys,
 *       extra keys, empty values, placeholder mismatches, missing code refs, or
 *       (with `--strict-unused`) unused keys.
 *
 * Examples:
 *   bun scripts/check-i18n.ts
 *   bun scripts/check-i18n.ts --detailed
 *   bun scripts/check-i18n.ts --pkg Hephaestus,Akaromi --detailed --only missing,unused
 *   bun scripts/check-i18n.ts --locale fr,de --detailed --only missing,extra
 *   bun scripts/check-i18n.ts --remove-unused --dry-run
 *   bun scripts/check-i18n.ts --pkg Akaromi --remove-unused --remove-extra
 *   bun scripts/check-i18n.ts --remove-duplicates --sort-keys
 */

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "..")
const STARTER_APPS = ["Akaromi", "Amadeus", "Apertune", "Astra", "Borealis", "Kiroshi", "Lynx", "Minerva", "Nyxis", "Reliquary", "Spica", "Vex"]

type IssueCategory = "invalid" | "dup" | "missing" | "extra" | "empty" | "placeholder" | "refs" | "unused"

const ALL_CATEGORIES: IssueCategory[] = ["invalid", "dup", "missing", "extra", "empty", "placeholder", "refs", "unused"]

const CATEGORY_ALIASES: Record<string, IssueCategory> = {
  invalid: "invalid",
  json: "invalid",
  dup: "dup",
  dups: "dup",
  duplicate: "dup",
  duplicates: "dup",
  missing: "missing",
  miss: "missing",
  "missing-keys": "missing",
  extra: "extra",
  orphan: "extra",
  orphaned: "extra",
  "extra-keys": "extra",
  empty: "empty",
  "empty-values": "empty",
  placeholder: "placeholder",
  placeholders: "placeholder",
  ph: "placeholder",
  refs: "refs",
  ref: "refs",
  "code-refs": "refs",
  "missing-refs": "refs",
  unused: "unused",
  "unused-keys": "unused",
}

interface CliOptions {
  help: boolean
  detailed: boolean
  quiet: boolean
  json: boolean
  strictUnused: boolean
  noColor: boolean
  packages: string[]
  locales: string[]
  only: Set<IssueCategory> | null
  limit: number | null
  removeUnused: boolean
  removeExtra: boolean
  removeDuplicates: boolean
  sortKeys: boolean
  dryRun: boolean
}

function printHelp() {
  console.log(`Multi-package i18n Integrity Checker & Cleaner for NamelessLiberty

Usage:
  bun scripts/check-i18n.ts [options]

Output options:
  -d, --detailed, -v, --verbose   Show full breakdown (exact files & keys for every issue)
      --only <types>              Filter detailed sections (comma-separated):
                                  invalid, dup, missing, extra, empty, placeholder, refs, unused
      --limit <n>                 Cap items printed per section/file in --detailed mode
  -q, --quiet                     Only show packages that have issues (or unused keys with --strict-unused)
      --json                      Output machine-readable JSON
      --no-color                  Disable ANSI colors (also respects NO_COLOR)

Filtering options:
      --pkg, --package <names>    Check only specified package(s) (comma-separated or repeatable)
      --locale <codes>            Check only specified locale(s), e.g. fr,de or fr.json

Validation options:
      --strict-unused             Exit with code 1 if any unused keys are found

Fix / cleanup options:
      --remove-unused             Remove unused keys from en.json and all locale files in selected package(s)
      --remove-extra              Remove extra/orphaned keys not in en.json from locale files
      --remove-duplicates         Rewrite files with duplicate JSON keys (keeps last value, matching JSON.parse)
      --sort-keys                 Reorder locale file keys to match en.json key order
      --dry-run                   Preview fix/cleanup changes without writing any files

General:
  -h, --help                      Show this help message

Examples:
  bun scripts/check-i18n.ts
  bun scripts/check-i18n.ts --detailed
  bun scripts/check-i18n.ts --pkg Hephaestus,Akaromi --detailed --only missing,unused
  bun scripts/check-i18n.ts --locale fr,de --detailed --only missing,extra
  bun scripts/check-i18n.ts --remove-unused --dry-run
  bun scripts/check-i18n.ts --pkg Akaromi --remove-unused --remove-extra
  bun scripts/check-i18n.ts --remove-duplicates --sort-keys`)
}

function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

function normalizeLocaleArg(raw: string): string {
  return raw.trim().replace(/\.json$/i, "")
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    help: false,
    detailed: false,
    quiet: false,
    json: false,
    strictUnused: false,
    noColor: false,
    packages: [],
    locales: [],
    only: null,
    limit: null,
    removeUnused: false,
    removeExtra: false,
    removeDuplicates: false,
    sortKeys: false,
    dryRun: false,
  }

  const requireValue = (flag: string, i: number): string => {
    const val = argv[i + 1]
    if (!val || val.startsWith("-")) {
      throw new Error(`Missing value for ${flag}`)
    }
    return val
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const eqIdx = arg.indexOf("=")
    const flag = eqIdx >= 0 ? arg.slice(0, eqIdx) : arg
    const inlineVal = eqIdx >= 0 ? arg.slice(eqIdx + 1) : null

    const getVal = (): string => {
      if (inlineVal !== null) return inlineVal
      const v = requireValue(flag, i)
      i++
      return v
    }

    switch (flag) {
      case "-h":
      case "--help":
        opts.help = true
        break
      case "-d":
      case "--detailed":
      case "-v":
      case "--verbose":
        opts.detailed = true
        break
      case "-q":
      case "--quiet":
        opts.quiet = true
        break
      case "--json":
        opts.json = true
        break
      case "--strict-unused":
        opts.strictUnused = true
        break
      case "--no-color":
        opts.noColor = true
        break
      case "--pkg":
      case "--package":
        opts.packages.push(...splitList(getVal()))
        break
      case "--locale":
      case "--locales":
        opts.locales.push(...splitList(getVal()).map(normalizeLocaleArg))
        break
      case "--only": {
        const parsed = new Set<IssueCategory>()
        for (const token of splitList(getVal())) {
          const mapped = CATEGORY_ALIASES[token.toLowerCase()]
          if (!mapped) {
            throw new Error(`Unknown --only category "${token}". Valid values: ${ALL_CATEGORIES.join(", ")}`)
          }
          parsed.add(mapped)
        }
        opts.only = opts.only ? new Set([...opts.only, ...parsed]) : parsed
        break
      }
      case "--limit": {
        const n = Number(getVal())
        if (!Number.isInteger(n) || n <= 0) {
          throw new Error(`--limit must be a positive integer`)
        }
        opts.limit = n
        break
      }
      case "--remove-unused":
        opts.removeUnused = true
        break
      case "--remove-extra":
        opts.removeExtra = true
        break
      case "--remove-duplicates":
        opts.removeDuplicates = true
        break
      case "--sort-keys":
        opts.sortKeys = true
        break
      case "--dry-run":
        opts.dryRun = true
        break
      default:
        throw new Error(`Unknown option: ${arg}. Run with --help for usage.`)
    }
  }

  return opts
}

function createColors(enabled: boolean) {
  const wrap = (code: string) => (s: string) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s)
  return {
    bold: wrap("1"),
    dim: wrap("2"),
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
    magenta: wrap("35"),
  }
}

interface PackageTarget {
  name: string
  namespace: string
  localesDir: string
  scanDirs: string[]
}

function getAppScanDirs(app: string): string[] {
  const dirs = [join(ROOT, app, "Lib/src"), join(ROOT, app, "Next/src")]
  const extRoot = join(ROOT, app, "Extensions")
  if (existsSync(extRoot) && statSync(extRoot).isDirectory()) {
    for (const entry of readdirSync(extRoot)) {
      const extSrc = join(extRoot, entry, "src")
      if (existsSync(extSrc) && statSync(extSrc).isDirectory()) {
        dirs.push(extSrc)
      }
    }
  }
  return dirs.filter((d) => existsSync(d))
}

const ALL_PACKAGES: PackageTarget[] = [
  {
    name: "Hephaestus",
    namespace: "hephaestus",
    localesDir: join(ROOT, "Hephaestus/locales"),
    scanDirs: [join(ROOT, "Hephaestus/src")].filter((d) => existsSync(d)),
  },
  {
    name: "Eleuthia",
    namespace: "eleuthia",
    localesDir: join(ROOT, "Eleuthia/Lib/locales"),
    scanDirs: getAppScanDirs("Eleuthia"),
  },
  ...STARTER_APPS.map((app) => ({
    name: app,
    namespace: app.toLowerCase(),
    localesDir: join(ROOT, app, "Lib/locales"),
    scanDirs: getAppScanDirs(app),
  })),
].filter((pkg) => existsSync(pkg.localesDir))

/** Finds duplicate keys within any JSON object using a lightweight recursive-descent scanner. */
function findDuplicateJsonKeys(source: string): string[] {
  const duplicates: string[] = []
  let i = 0
  const len = source.length

  const skipWs = () => {
    while (i < len && /\s/.test(source[i]!)) i++
  }

  const readString = (): string => {
    i++
    let out = ""
    while (i < len) {
      const ch = source[i++]!
      if (ch === "\\") {
        out += source[i++] ?? ""
      } else if (ch === '"') {
        break
      } else {
        out += ch
      }
    }
    return out
  }

  const parseValue = (path: string) => {
    skipWs()
    const ch = source[i]
    if (ch === "{") {
      i++
      const seen = new Set<string>()
      skipWs()
      if (source[i] === "}") {
        i++
        return
      }
      while (i < len) {
        skipWs()
        if (source[i] !== '"') break
        const key = readString()
        const nextPath = path ? `${path}.${key}` : key
        if (seen.has(key)) duplicates.push(nextPath)
        seen.add(key)
        skipWs()
        if (source[i] === ":") i++
        parseValue(nextPath)
        skipWs()
        if (source[i] === ",") {
          i++
          continue
        }
        if (source[i] === "}") {
          i++
          break
        }
      }
    } else if (ch === "[") {
      i++
      skipWs()
      if (source[i] === "]") {
        i++
        return
      }
      while (i < len) {
        parseValue(path)
        skipWs()
        if (source[i] === ",") {
          i++
          continue
        }
        if (source[i] === "]") {
          i++
          break
        }
      }
    } else if (ch === '"') {
      readString()
    } else {
      while (i < len && !/[,\]}\s]/.test(source[i]!)) i++
    }
  }

  parseValue("")
  return duplicates
}

function flattenKeys(obj: Record<string, unknown>, prefix = ""): Map<string, string> {
  const out = new Map<string, string>()
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k
    if (typeof v === "object" && v !== null && !Array.isArray(v)) {
      for (const [fk, fv] of flattenKeys(v as Record<string, unknown>, path)) {
        out.set(fk, fv)
      }
    } else {
      out.set(path, String(v ?? ""))
    }
  }
  return out
}

function extractPlaceholders(value: string): string[] {
  const matches = value.match(/\{(\w+)\}/g) ?? []
  return Array.from(new Set(matches)).sort()
}

function walkSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry === ".next") continue
    const full = join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) walkSourceFiles(full, acc)
    else if (/\.(ts|tsx)$/.test(entry)) acc.push(full)
  }
  return acc
}

interface JsonFormatting {
  indent: number
  eol: "\n" | "\r\n"
  trailingNewline: boolean
}

function detectFormatting(raw: string): JsonFormatting {
  return {
    indent: raw.match(/\r?\n( +)"/)?.[1]?.length ?? 2,
    eol: raw.includes("\r\n") ? "\r\n" : "\n",
    trailingNewline: raw.endsWith("\n"),
  }
}

function serializeJson(obj: unknown, fmt: JsonFormatting): string {
  let text = JSON.stringify(obj, null, fmt.indent)
  if (fmt.eol === "\r\n") text = text.replace(/\n/g, "\r\n")
  if (fmt.trailingNewline) text += fmt.eol
  return text
}

function deleteKeyPath(obj: Record<string, unknown>, parts: string[], depth = 0): boolean {
  const key = parts[depth]
  if (key === undefined || !(key in obj)) return false
  if (depth === parts.length - 1) {
    delete obj[key]
    return true
  }
  const child = obj[key]
  if (typeof child === "object" && child !== null && !Array.isArray(child)) {
    const deleted = deleteKeyPath(child as Record<string, unknown>, parts, depth + 1)
    if (deleted && depth > 0 && Object.keys(child).length === 0) {
      delete obj[key]
    }
    return deleted
  }
  return false
}

function pruneKeyPaths(obj: Record<string, unknown>, fullPaths: string[]): string[] {
  const removed: string[] = []
  for (const fullPath of fullPaths) {
    if (deleteKeyPath(obj, fullPath.split("."))) {
      removed.push(fullPath)
    }
  }
  return removed
}

function reorderLike(target: Record<string, unknown>, template: Record<string, unknown>): { result: Record<string, unknown>; changed: boolean } {
  const result: Record<string, unknown> = {}
  const targetKeys = Object.keys(target)
  let changed = false

  for (const key of Object.keys(template)) {
    if (!(key in target)) continue
    const tVal = template[key]
    const v = target[key]
    if (typeof v === "object" && v !== null && !Array.isArray(v) && typeof tVal === "object" && tVal !== null && !Array.isArray(tVal)) {
      const nested = reorderLike(v as Record<string, unknown>, tVal as Record<string, unknown>)
      result[key] = nested.result
      if (nested.changed) changed = true
    } else {
      result[key] = v
    }
  }

  for (const key of targetKeys) {
    if (!(key in result)) {
      result[key] = target[key]
    }
  }

  const nextKeys = Object.keys(result)
  if (!changed && nextKeys.length === targetKeys.length) {
    for (let i = 0; i < nextKeys.length; i++) {
      if (nextKeys[i] !== targetKeys[i]) {
        changed = true
        break
      }
    }
  }

  return { result, changed }
}

interface PackageReport {
  name: string
  namespace: string
  localesChecked: number
  totalKeysInEn: number
  invalidJsonFiles: number
  duplicateKeyFiles: number
  missingKeyFiles: number
  extraKeyFiles: number
  emptyValueFiles: number
  placeholderMismatchCount: number
  missingCodeRefCount: number
  unusedKeyCount: number
  invalidJson: Record<string, string>
  duplicateKeys: Record<string, string[]>
  missingKeys: Record<string, string[]>
  extraKeys: Record<string, string[]>
  emptyValues: Record<string, string[]>
  placeholderMismatches: Array<{ file: string; key: string; expected: string[]; actual: string[] }>
  missingCodeRefs: Record<string, string[]>
  unusedKeys: string[]
  enValues: Record<string, string>
}

interface FileAction {
  package: string
  file: string
  path: string
  removedUnused: string[]
  removedExtra: string[]
  deduplicatedKeys: string[]
  sortedKeys: boolean
  wrote: boolean
}

function collectHephaestusContext(): { suffixes: Set<string>; externalUsedSuffixes: Set<string> } {
  const suffixes = new Set<string>()
  const externalUsedSuffixes = new Set<string>()
  const hephEnPath = join(ROOT, "Hephaestus/locales/en.json")
  if (existsSync(hephEnPath)) {
    try {
      const hephMap = flattenKeys(JSON.parse(readFileSync(hephEnPath, "utf8")) as Record<string, unknown>)
      for (const k of hephMap.keys()) suffixes.add(k.replace(/^hephaestus\./, ""))
    } catch {
      // Malformed Hephaestus en.json will be reported by checkPackage
    }
  }

  const thStaticRegex = /\bth\(\s*["']([a-zA-Z0-9_.-]+)["']/g
  const thDynRegex = /\bth\(\s*`([a-zA-Z0-9_.-]+)\.\$\{/g

  for (const pkg of ALL_PACKAGES) {
    if (pkg.name === "Hephaestus") continue
    for (const dir of pkg.scanDirs) {
      for (const file of walkSourceFiles(dir)) {
        const content = readFileSync(file, "utf8")
        let match: RegExpExecArray | null
        thStaticRegex.lastIndex = 0
        while ((match = thStaticRegex.exec(content)) !== null) {
          externalUsedSuffixes.add(match[1]!)
        }
        thDynRegex.lastIndex = 0
        while ((match = thDynRegex.exec(content)) !== null) {
          const prefix = `${match[1]}.`
          for (const k of suffixes) {
            if (k.startsWith(prefix)) externalUsedSuffixes.add(k)
          }
        }
      }
    }
  }

  return { suffixes, externalUsedSuffixes }
}

function getLocaleFiles(localesDir: string, localeFilter: Set<string> | null): string[] {
  return readdirSync(localesDir)
    .filter((f) => f.endsWith(".json") && f !== "en.json")
    .filter((f) => {
      if (!localeFilter) return true
      return localeFilter.has(f.replace(/\.json$/i, "").toLowerCase())
    })
    .sort()
}

function checkPackage(
  pkg: PackageTarget,
  hephContext: { suffixes: Set<string>; externalUsedSuffixes: Set<string> },
  localeFilter: Set<string> | null
): PackageReport {
  const enPath = join(pkg.localesDir, "en.json")
  const invalidJson: Record<string, string> = {}
  const duplicateKeys: Record<string, string[]> = {}
  const missingKeys: Record<string, string[]> = {}
  const extraKeys: Record<string, string[]> = {}
  const emptyValues: Record<string, string[]> = {}
  const placeholderMismatches: Array<{ file: string; key: string; expected: string[]; actual: string[] }> = []

  const includeEn = !localeFilter || localeFilter.has("en")
  let enObj: Record<string, unknown> = {}
  let enKeys = new Map<string, string>()

  try {
    const enRaw = readFileSync(enPath, "utf8")
    enObj = JSON.parse(enRaw) as Record<string, unknown>
    enKeys = flattenKeys(enObj)
    if (includeEn) {
      const enDupes = findDuplicateJsonKeys(enRaw)
      if (enDupes.length > 0) duplicateKeys["en.json"] = enDupes
    }
  } catch (err) {
    invalidJson["en.json"] = err instanceof Error ? err.message : String(err)
  }

  const localeFiles = getLocaleFiles(pkg.localesDir, localeFilter)

  for (const file of localeFiles) {
    let raw: string
    let parsed: Record<string, unknown>
    try {
      raw = readFileSync(join(pkg.localesDir, file), "utf8")
      parsed = JSON.parse(raw) as Record<string, unknown>
    } catch (err) {
      invalidJson[file] = err instanceof Error ? err.message : String(err)
      continue
    }

    const dupes = findDuplicateJsonKeys(raw)
    if (dupes.length > 0) duplicateKeys[file] = dupes

    const map = flattenKeys(parsed)
    const missing: string[] = []
    const extra: string[] = []
    const empty: string[] = []

    for (const [k, enVal] of enKeys) {
      if (!map.has(k)) {
        missing.push(k)
        continue
      }
      const val = map.get(k)!
      if (val.trim().length === 0) empty.push(k)
      const exp = extractPlaceholders(enVal)
      const act = extractPlaceholders(val)
      if (exp.join(",") !== act.join(",")) {
        placeholderMismatches.push({ file, key: k, expected: exp, actual: act })
      }
    }
    for (const k of map.keys()) {
      if (!enKeys.has(k)) extra.push(k)
    }

    if (missing.length > 0) missingKeys[file] = missing
    if (extra.length > 0) extraKeys[file] = extra
    if (empty.length > 0) emptyValues[file] = empty
  }

  // Also check empty values in en.json when included
  if (includeEn && enKeys.size > 0) {
    const emptyEn: string[] = []
    for (const [k, val] of enKeys) {
      if (val.trim().length === 0) emptyEn.push(k)
    }
    if (emptyEn.length > 0) emptyValues["en.json"] = emptyEn
  }

  const usedKeySuffixes = new Set<string>()
  const missingCodeRefs = new Map<string, Set<string>>()
  const nsPrefix = new RegExp(`^${pkg.namespace}\\.`)
  const allEnSuffixes = new Set(Array.from(enKeys.keys()).map((k) => k.replace(nsPrefix, "")))
  const enValues: Record<string, string> = {}
  for (const [k, v] of enKeys) {
    enValues[k] = v
  }

  if (pkg.name === "Hephaestus") {
    for (const ref of hephContext.externalUsedSuffixes) {
      usedKeySuffixes.add(ref)
    }
  }

  const keyRefRegex = /\b(?:t|lookupDefaultMessage)\(\s*["']([a-zA-Z0-9_.-]+)["']/g
  const hephRefRegex = /\bth\(\s*["']([a-zA-Z0-9_.-]+)["']/g
  const dynRefRegex = /\b(?:t|lookupDefaultMessage)\(\s*`([a-zA-Z0-9_.-]+)\.\$\{/g

  for (const dir of pkg.scanDirs) {
    for (const file of walkSourceFiles(dir)) {
      const content = readFileSync(file, "utf8")
      const relFile = relative(ROOT, file).replace(/\\/g, "/")
      let match: RegExpExecArray | null

      keyRefRegex.lastIndex = 0
      while ((match = keyRefRegex.exec(content)) !== null) {
        const ref = match[1]!
        usedKeySuffixes.add(ref)
        if (ref.includes(".") && !allEnSuffixes.has(ref)) {
          const set = missingCodeRefs.get(ref) ?? new Set<string>()
          set.add(relFile)
          missingCodeRefs.set(ref, set)
        }
      }

      if (pkg.name !== "Hephaestus") {
        hephRefRegex.lastIndex = 0
        while ((match = hephRefRegex.exec(content)) !== null) {
          const ref = match[1]!
          if (ref.includes(".") && !hephContext.suffixes.has(ref)) {
            const set = missingCodeRefs.get(`hephaestus.${ref}`) ?? new Set<string>()
            set.add(relFile)
            missingCodeRefs.set(`hephaestus.${ref}`, set)
          }
        }
      }

      dynRefRegex.lastIndex = 0
      while ((match = dynRefRegex.exec(content)) !== null) {
        const prefix = `${match[1]}.`
        for (const k of allEnSuffixes) {
          if (k.startsWith(prefix)) usedKeySuffixes.add(k)
        }
      }
    }
  }

  const unusedKeys = Array.from(allEnSuffixes)
    .filter((k) => !usedKeySuffixes.has(k))
    .sort()

  const sortedMissingRefs: Record<string, string[]> = {}
  for (const key of Array.from(missingCodeRefs.keys()).sort()) {
    sortedMissingRefs[key] = Array.from(missingCodeRefs.get(key)!).sort()
  }

  return {
    name: pkg.name,
    namespace: pkg.namespace,
    localesChecked: localeFiles.length + (includeEn ? 1 : 0),
    totalKeysInEn: enKeys.size,
    invalidJsonFiles: Object.keys(invalidJson).length,
    duplicateKeyFiles: Object.keys(duplicateKeys).length,
    missingKeyFiles: Object.keys(missingKeys).length,
    extraKeyFiles: Object.keys(extraKeys).length,
    emptyValueFiles: Object.keys(emptyValues).length,
    placeholderMismatchCount: placeholderMismatches.length,
    missingCodeRefCount: Object.keys(sortedMissingRefs).length,
    unusedKeyCount: unusedKeys.length,
    invalidJson,
    duplicateKeys,
    missingKeys,
    extraKeys,
    emptyValues,
    placeholderMismatches,
    missingCodeRefs: sortedMissingRefs,
    unusedKeys,
    enValues,
  }
}

function applyFixes(
  pkgs: PackageTarget[],
  reports: PackageReport[],
  opts: CliOptions,
  localeFilter: Set<string> | null
): FileAction[] {
  const actions: FileAction[] = []

  for (let idx = 0; idx < pkgs.length; idx++) {
    const pkg = pkgs[idx]!
    const report = reports[idx]!
    if (report.invalidJson["en.json"]) continue

    const enPath = join(pkg.localesDir, "en.json")
    const enRaw = readFileSync(enPath, "utf8")
    const enFmt = detectFormatting(enRaw)
    const enObj = JSON.parse(enRaw) as Record<string, unknown>
    const enKeySet = new Set(flattenKeys(enObj).keys())

    const unusedFullPaths = report.unusedKeys.map((k) => `${pkg.namespace}.${k}`)

    // For --remove-unused, always touch every locale file so translations stay in sync with en.json.
    // Otherwise respect --locale filter.
    const targetFilter = opts.removeUnused ? null : localeFilter
    const filesToProcess = [
      ...(!targetFilter || targetFilter.has("en") ? ["en.json"] : []),
      ...getLocaleFiles(pkg.localesDir, targetFilter),
    ]

    for (const file of filesToProcess) {
      const filePath = join(pkg.localesDir, file)
      let raw: string
      let parsed: Record<string, unknown>
      try {
        raw = readFileSync(filePath, "utf8")
        parsed = JSON.parse(raw) as Record<string, unknown>
      } catch {
        continue
      }

      const fmt = detectFormatting(raw)
      const isEn = file === "en.json"
      let removedUnused: string[] = []
      let removedExtra: string[] = []
      let deduplicatedKeys: string[] = []
      let sortedKeys = false

      if (opts.removeDuplicates) {
        deduplicatedKeys = findDuplicateJsonKeys(raw)
      }

      if (opts.removeUnused && unusedFullPaths.length > 0) {
        removedUnused = pruneKeyPaths(parsed, unusedFullPaths)
      }

      if (opts.removeExtra && !isEn) {
        const extraPaths = Array.from(flattenKeys(parsed).keys()).filter((k) => !enKeySet.has(k))
        if (extraPaths.length > 0) {
          removedExtra = pruneKeyPaths(parsed, extraPaths)
        }
      }

      if (opts.sortKeys && !isEn) {
        const reordered = reorderLike(parsed, enObj)
        if (reordered.changed) {
          parsed = reordered.result
          sortedKeys = true
        }
      }

      const didChange =
        removedUnused.length > 0 ||
        removedExtra.length > 0 ||
        deduplicatedKeys.length > 0 ||
        sortedKeys

      if (!didChange) continue

      const serialized = serializeJson(parsed, isEn ? enFmt : fmt)
      if (!opts.dryRun && serialized !== raw) {
        writeFileSync(filePath, serialized, "utf8")
      }

      actions.push({
        package: pkg.name,
        file,
        path: relative(ROOT, filePath).replace(/\\/g, "/"),
        removedUnused,
        removedExtra,
        deduplicatedKeys,
        sortedKeys,
        wrote: !opts.dryRun && serialized !== raw,
      })
    }
  }

  return actions
}

function hasBlockingError(r: PackageReport, strictUnused: boolean): boolean {
  return (
    r.invalidJsonFiles > 0 ||
    r.duplicateKeyFiles > 0 ||
    r.missingKeyFiles > 0 ||
    r.extraKeyFiles > 0 ||
    r.emptyValueFiles > 0 ||
    r.placeholderMismatchCount > 0 ||
    r.missingCodeRefCount > 0 ||
    (strictUnused && r.unusedKeyCount > 0)
  )
}

function truncate<T>(items: T[], limit: number | null): { shown: T[]; omitted: number } {
  if (limit === null || items.length <= limit) return { shown: items, omitted: 0 }
  return { shown: items.slice(0, limit), omitted: items.length - limit }
}

function previewText(text: string, max = 48): string {
  const clean = text.replace(/\s+/g, " ").trim()
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean
}

function printActions(actions: FileAction[], dryRun: boolean, c: ReturnType<typeof createColors>, limit: number | null) {
  if (actions.length === 0) {
    console.log(c.dim(dryRun ? "Dry run: no files would be modified." : "No files needed modification."))
    return
  }

  const label = dryRun ? c.yellow("[DRY RUN]") : c.green("[UPDATED]")
  const totalUnusedRemoved = actions.reduce((s, a) => s + a.removedUnused.length, 0)
  const totalExtraRemoved = actions.reduce((s, a) => s + a.removedExtra.length, 0)
  const totalDupesFixed = actions.reduce((s, a) => s + a.deduplicatedKeys.length, 0)
  const totalSorted = actions.filter((a) => a.sortedKeys).length

  console.log(
    `${label} ${actions.length} file(s)` +
      (totalUnusedRemoved ? `  unusedRemoved=${totalUnusedRemoved}` : "") +
      (totalExtraRemoved ? `  extraRemoved=${totalExtraRemoved}` : "") +
      (totalDupesFixed ? `  dupesFixed=${totalDupesFixed}` : "") +
      (totalSorted ? `  sorted=${totalSorted}` : "")
  )

  // Group by package for compact readable output
  const byPkg = new Map<string, FileAction[]>()
  for (const a of actions) {
    const list = byPkg.get(a.package) ?? []
    list.push(a)
    byPkg.set(a.package, list)
  }

  for (const [pkgName, list] of byPkg) {
    console.log(`  ${c.bold(pkgName)} (${list.length} file(s)):`)
    const shownFiles = truncate(list, limit)
    for (const a of shownFiles.shown) {
      const parts: string[] = []
      if (a.removedUnused.length) parts.push(`-${a.removedUnused.length} unused`)
      if (a.removedExtra.length) parts.push(`-${a.removedExtra.length} extra`)
      if (a.deduplicatedKeys.length) parts.push(`-${a.deduplicatedKeys.length} dup`)
      if (a.sortedKeys) parts.push("sorted")
      console.log(`    ${c.cyan(a.file)} ${c.dim(`(${parts.join(", ")})`)}`)
    }
    if (shownFiles.omitted > 0) {
      console.log(c.dim(`    … and ${shownFiles.omitted} more file(s)`))
    }

    // Show exact unused keys removed once per package (since it's identical across locales)
    const sampleUnused = list.find((a) => a.removedUnused.length > 0)?.removedUnused ?? []
    if (sampleUnused.length > 0) {
      const { shown, omitted } = truncate(sampleUnused, limit)
      console.log(c.dim(`    removed unused keys: ${shown.join(", ")}${omitted > 0 ? ` … (+${omitted} more)` : ""}`))
    }
  }
  console.log("")
}

function shouldShowCategory(only: Set<IssueCategory> | null, cat: IssueCategory): boolean {
  return only === null || only.has(cat)
}

function printDetailedPackage(r: PackageReport, opts: CliOptions, c: ReturnType<typeof createColors>) {
  const show = (cat: IssueCategory) => shouldShowCategory(opts.only, cat)
  const sectionsPrinted: string[] = []

  if (show("invalid") && r.invalidJsonFiles > 0) {
    sectionsPrinted.push("invalid")
    console.log(`    ${c.red("Invalid JSON")} (${r.invalidJsonFiles} file(s)):`)
    for (const [file, err] of Object.entries(r.invalidJson)) {
      console.log(`      ${c.bold(file)}: ${err}`)
    }
  }

  if (show("dup") && r.duplicateKeyFiles > 0) {
    sectionsPrinted.push("dup")
    console.log(`    ${c.red("Duplicate keys")} (${r.duplicateKeyFiles} file(s)):`)
    for (const [file, keys] of Object.entries(r.duplicateKeys)) {
      const { shown, omitted } = truncate(keys, opts.limit)
      console.log(`      ${c.bold(file)} (${keys.length}):`)
      for (const k of shown) console.log(`        - ${k}`)
      if (omitted > 0) console.log(c.dim(`        … and ${omitted} more`))
    }
  }

  if (show("missing") && r.missingKeyFiles > 0) {
    sectionsPrinted.push("missing")
    console.log(`    ${c.red("Missing translations")} (${r.missingKeyFiles} file(s)):`)
    const fileEntries = Object.entries(r.missingKeys)
    const { shown: shownFiles, omitted: omittedFiles } = truncate(fileEntries, opts.limit)
    for (const [file, keys] of shownFiles) {
      const { shown, omitted } = truncate(keys, opts.limit)
      console.log(`      ${c.bold(file)} (${keys.length}):`)
      for (const k of shown) {
        const enPreview = r.enValues[k]
        console.log(`        - ${k}${enPreview ? c.dim(`  ("${previewText(enPreview)}")`) : ""}`)
      }
      if (omitted > 0) console.log(c.dim(`        … and ${omitted} more`))
    }
    if (omittedFiles > 0) console.log(c.dim(`      … and ${omittedFiles} more file(s)`))
  }

  if (show("extra") && r.extraKeyFiles > 0) {
    sectionsPrinted.push("extra")
    console.log(`    ${c.yellow("Extra / orphaned keys")} (${r.extraKeyFiles} file(s)):`)
    const fileEntries = Object.entries(r.extraKeys)
    const { shown: shownFiles, omitted: omittedFiles } = truncate(fileEntries, opts.limit)
    for (const [file, keys] of shownFiles) {
      const { shown, omitted } = truncate(keys, opts.limit)
      console.log(`      ${c.bold(file)} (${keys.length}):`)
      for (const k of shown) console.log(`        - ${k}`)
      if (omitted > 0) console.log(c.dim(`        … and ${omitted} more`))
    }
    if (omittedFiles > 0) console.log(c.dim(`      … and ${omittedFiles} more file(s)`))
  }

  if (show("empty") && r.emptyValueFiles > 0) {
    sectionsPrinted.push("empty")
    console.log(`    ${c.red("Empty values")} (${r.emptyValueFiles} file(s)):`)
    const fileEntries = Object.entries(r.emptyValues)
    const { shown: shownFiles, omitted: omittedFiles } = truncate(fileEntries, opts.limit)
    for (const [file, keys] of shownFiles) {
      const { shown, omitted } = truncate(keys, opts.limit)
      console.log(`      ${c.bold(file)} (${keys.length}):`)
      for (const k of shown) console.log(`        - ${k}`)
      if (omitted > 0) console.log(c.dim(`        … and ${omitted} more`))
    }
    if (omittedFiles > 0) console.log(c.dim(`      … and ${omittedFiles} more file(s)`))
  }

  if (show("placeholder") && r.placeholderMismatchCount > 0) {
    sectionsPrinted.push("placeholder")
    console.log(`    ${c.red("Placeholder mismatches")} (${r.placeholderMismatchCount}):`)
    const { shown, omitted } = truncate(r.placeholderMismatches, opts.limit)
    for (const m of shown) {
      const exp = m.expected.length > 0 ? m.expected.join(", ") : "(none)"
      const act = m.actual.length > 0 ? m.actual.join(", ") : "(none)"
      console.log(`      ${c.bold(m.file)} → ${m.key}: expected ${c.green(exp)}, got ${c.red(act)}`)
    }
    if (omitted > 0) console.log(c.dim(`      … and ${omitted} more`))
  }

  if (show("refs") && r.missingCodeRefCount > 0) {
    sectionsPrinted.push("refs")
    console.log(`    ${c.red("Missing code references")} (${r.missingCodeRefCount}):`)
    const entries = Object.entries(r.missingCodeRefs)
    const { shown, omitted } = truncate(entries, opts.limit)
    for (const [ref, files] of shown) {
      console.log(`      ${c.bold(ref)} ${c.dim(`(${files.join(", ")})`)}`)
    }
    if (omitted > 0) console.log(c.dim(`      … and ${omitted} more`))
  }

  if (show("unused") && r.unusedKeyCount > 0) {
    sectionsPrinted.push("unused")
    console.log(`    ${c.yellow("Unused keys")} (${r.unusedKeyCount}):`)
    const { shown, omitted } = truncate(r.unusedKeys, opts.limit)
    for (const k of shown) {
      const fullKey = `${r.namespace}.${k}`
      const enPreview = r.enValues[fullKey]
      console.log(`      - ${k}${enPreview ? c.dim(`  ("${previewText(enPreview)}")`) : ""}`)
    }
    if (omitted > 0) console.log(c.dim(`      … and ${omitted} more`))
  }

  return sectionsPrinted.length
}

function main() {
  let opts: CliOptions
  try {
    opts = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  if (opts.help) {
    printHelp()
    process.exit(0)
  }

  const useColor = !opts.noColor && !opts.json && !process.env.NO_COLOR && Boolean(process.stdout.isTTY)
  const c = createColors(useColor)

  let selectedPackages = ALL_PACKAGES
  if (opts.packages.length > 0) {
    const wanted = new Set(opts.packages.map((p) => p.toLowerCase()))
    const known = new Set(ALL_PACKAGES.map((p) => p.name.toLowerCase()))
    const unknown = opts.packages.filter((p) => !known.has(p.toLowerCase()))
    if (unknown.length > 0) {
      console.error(`Error: Unknown package(s): ${unknown.join(", ")}. Available: ${ALL_PACKAGES.map((p) => p.name).join(", ")}`)
      process.exit(1)
    }
    selectedPackages = ALL_PACKAGES.filter((p) => wanted.has(p.name.toLowerCase()))
  }

  const localeFilter = opts.locales.length > 0 ? new Set(opts.locales.map((l) => l.toLowerCase())) : null
  const wantsFix = opts.removeUnused || opts.removeExtra || opts.removeDuplicates || opts.sortKeys

  if (opts.removeUnused && localeFilter && !opts.json) {
    console.log(c.yellow("Note: --remove-unused applies to all locale files in selected package(s) to keep them in sync with en.json.\n"))
  }

  if (opts.dryRun && !wantsFix && !opts.json) {
    console.log(c.yellow("Note: --dry-run has no effect without a fix flag (--remove-unused, --remove-extra, --remove-duplicates, --sort-keys).\n"))
  }

  const hephContext = collectHephaestusContext()
  let reports = selectedPackages.map((pkg) => checkPackage(pkg, hephContext, localeFilter))
  let actions: FileAction[] = []

  if (wantsFix) {
    actions = applyFixes(selectedPackages, reports, opts, localeFilter)
    if (!opts.dryRun && actions.length > 0) {
      const updatedHephContext = collectHephaestusContext()
      reports = selectedPackages.map((pkg) => checkPackage(pkg, updatedHephContext, localeFilter))
    }
  }

  const hasError = reports.some((r) => hasBlockingError(r, opts.strictUnused))

  const totals = {
    packages: reports.length,
    localeFiles: reports.reduce((s, r) => s + r.localesChecked, 0),
    invalidJsonFiles: reports.reduce((s, r) => s + r.invalidJsonFiles, 0),
    duplicateKeyFiles: reports.reduce((s, r) => s + r.duplicateKeyFiles, 0),
    missingKeyFiles: reports.reduce((s, r) => s + r.missingKeyFiles, 0),
    extraKeyFiles: reports.reduce((s, r) => s + r.extraKeyFiles, 0),
    emptyValueFiles: reports.reduce((s, r) => s + r.emptyValueFiles, 0),
    placeholderMismatches: reports.reduce((s, r) => s + r.placeholderMismatchCount, 0),
    missingCodeRefs: reports.reduce((s, r) => s + r.missingCodeRefCount, 0),
    unusedKeys: reports.reduce((s, r) => s + r.unusedKeyCount, 0),
  }

  if (opts.json) {
    const jsonPackages = reports.map(({ enValues: _enValues, ...rest }) => rest)
    console.log(
      JSON.stringify(
        {
          packages: jsonPackages,
          totals,
          ...(wantsFix ? { dryRun: opts.dryRun, actions } : {}),
          hasError,
        },
        null,
        2
      )
    )
    process.exit(hasError ? 1 : 0)
  }

  if (wantsFix) {
    printActions(actions, opts.dryRun, c, opts.limit)
  }

  const nameWidth = Math.max(11, ...reports.map((r) => r.name.length))
  console.log(
    c.bold(`Checked ${totals.packages} package(s) (${totals.localeFiles} total locale file(s))`) +
      (localeFilter ? c.dim(` [locales: ${opts.locales.join(", ")}]`) : "")
  )

  for (const r of reports) {
    const failed = hasBlockingError(r, opts.strictUnused)
    const hasUnused = r.unusedKeyCount > 0
    if (opts.quiet && !failed && !(opts.detailed && hasUnused)) continue

    const badge = failed ? c.red("[FAIL]") : c.green("[OK]  ")
    const stats = [
      r.invalidJsonFiles > 0 ? c.red(`bad=${r.invalidJsonFiles}`) : null,
      `dup=${r.duplicateKeyFiles > 0 ? c.red(String(r.duplicateKeyFiles)) : "0"}`,
      `miss=${r.missingKeyFiles > 0 ? c.red(String(r.missingKeyFiles)) : "0"}`,
      `extra=${r.extraKeyFiles > 0 ? c.yellow(String(r.extraKeyFiles)) : "0"}`,
      `empty=${r.emptyValueFiles > 0 ? c.red(String(r.emptyValueFiles)) : "0"}`,
      `ph=${r.placeholderMismatchCount > 0 ? c.red(String(r.placeholderMismatchCount)) : "0"}`,
      `refs=${r.missingCodeRefCount > 0 ? c.red(String(r.missingCodeRefCount)) : "0"}`,
      `unused=${r.unusedKeyCount > 0 ? (opts.strictUnused ? c.red(String(r.unusedKeyCount)) : c.yellow(String(r.unusedKeyCount))) : "0"}`,
    ]
      .filter(Boolean)
      .join(" ")

    console.log(
      `  ${badge} ${r.name.padEnd(nameWidth)} ${c.dim(`(${String(r.localesChecked).padStart(2)} locales, ${String(r.totalKeysInEn).padStart(3)} keys)`)}  ${stats}`
    )

    if (opts.detailed) {
      printDetailedPackage(r, opts, c)
    } else if (failed) {
      if (r.invalidJsonFiles > 0) console.log(`         ${c.red("invalid json:")} ${Object.keys(r.invalidJson).join(", ")}`)
      if (r.missingCodeRefCount > 0) console.log(`         ${c.red("missing code refs:")} ${Object.keys(r.missingCodeRefs).join(", ")}`)
      if (r.missingKeyFiles > 0) {
        const { shown, omitted } = truncate(Object.keys(r.missingKeys), 5)
        console.log(`         ${c.red("missing key files:")} ${shown.join(", ")}${omitted > 0 ? ` (+${omitted} more)` : ""}`)
      }
      if (r.duplicateKeyFiles > 0) console.log(`         ${c.red("duplicate key files:")} ${Object.keys(r.duplicateKeys).join(", ")}`)
      if (r.extraKeyFiles > 0) {
        const { shown, omitted } = truncate(Object.keys(r.extraKeys), 5)
        console.log(`         ${c.yellow("extra key files:")} ${shown.join(", ")}${omitted > 0 ? ` (+${omitted} more)` : ""}`)
      }
    }
  }

  if (!opts.detailed && (hasError || totals.unusedKeys > 0)) {
    console.log(c.dim("\nTip: Run with --detailed to inspect exact files and keys (or --help for cleanup options)."))
  }

  process.exit(hasError ? 1 : 0)
}

main()
