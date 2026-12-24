/**
 * Multi-package i18n Integrity Checker for NamelessLiberty.
 * Validates EVERY package/app's own `locales/` folder independently:
 *   - Hephaestus/locales (namespace: hephaestus)
 *   - Eleuthia/locales   (namespace: eleuthia)
 *   - Akaromi..Vex/locales (namespace: <appId>)
 *
 * Checks per package:
 *  1. Duplicate JSON keys (parsed from raw text, since JSON.parse swallows dupes)
 *  2. Missing keys in every locale relative to `en.json`
 *  3. Extra / orphaned keys not present in `en.json`
 *  4. Empty string values
 *  5. Interpolation placeholder mismatches (`{count}`, `{column}`, etc.)
 *  6. Unused keys defined in `en.json` but never referenced in that package's source files
 *  7. Missing code references (`t("foo.bar")` not found in that package's `en.json`)
 *
 * Usage:
 *   bun scripts/check-i18n.ts [--strict-unused] [--json]
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative } from "node:path"

const ROOT = join(import.meta.dir, "..")
const STARTER_APPS = ["Akaromi", "Amadeus", "Apertune", "Astra", "Borealis", "Kiroshi", "Lynx", "Minerva", "Nyxis", "Reliquary", "Spica", "Vex"]

interface PackageTarget {
  name: string
  namespace: string
  localesDir: string
  scanDirs: string[]
}

const PACKAGES: PackageTarget[] = [
  {
    name: "Hephaestus",
    namespace: "hephaestus",
    localesDir: join(ROOT, "Hephaestus/locales"),
    scanDirs: [join(ROOT, "Hephaestus/src")],
  },
  {
    name: "Eleuthia",
    namespace: "eleuthia",
    localesDir: join(ROOT, "Eleuthia/Lib/locales"),
    scanDirs: [join(ROOT, "Eleuthia/Lib/src"), join(ROOT, "Eleuthia/Next/src")].filter((d) => existsSync(d)),
  },
  ...STARTER_APPS.map((app) => ({
    name: app,
    namespace: app.toLowerCase(),
    localesDir: join(ROOT, app, "Lib/locales"),
    scanDirs: [join(ROOT, app, "Lib/src"), join(ROOT, app, "Next/src")].filter((d) => existsSync(d)),
  })),
].filter((pkg) => existsSync(pkg.localesDir))

const args = new Set(process.argv.slice(2))
const strictUnused = args.has("--strict-unused")
const jsonMode = args.has("--json")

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

interface PackageReport {
  name: string
  namespace: string
  localesChecked: number
  totalKeysInEn: number
  duplicateKeyFiles: number
  missingKeyFiles: number
  extraKeyFiles: number
  emptyValueFiles: number
  placeholderMismatchCount: number
  missingCodeRefCount: number
  unusedKeyCount: number
  duplicateKeys: Record<string, string[]>
  missingKeys: Record<string, string[]>
  extraKeys: Record<string, string[]>
  emptyValues: Record<string, string[]>
  placeholderMismatches: Array<{ file: string; key: string; expected: string[]; actual: string[] }>
  missingCodeRefs: Record<string, string[]>
  unusedKeys: string[]
}

// Collect all known Hephaestus keys so `th("common.clear")` in consumer apps isn't misflagged
const allHephaestusSuffixes = new Set<string>()
const hephEnPath = join(ROOT, "Hephaestus/locales/en.json")
if (existsSync(hephEnPath)) {
  const hephMap = flattenKeys(JSON.parse(readFileSync(hephEnPath, "utf8")) as Record<string, unknown>)
  for (const k of hephMap.keys()) allHephaestusSuffixes.add(k.replace(/^hephaestus\./, ""))
}

function checkPackage(pkg: PackageTarget): PackageReport {
  const enPath = join(pkg.localesDir, "en.json")
  const enRaw = readFileSync(enPath, "utf8")
  const enObj = JSON.parse(enRaw) as Record<string, unknown>
  const enKeys = flattenKeys(enObj)
  const duplicateKeys: Record<string, string[]> = {}
  const enDupes = findDuplicateJsonKeys(enRaw)
  if (enDupes.length > 0) duplicateKeys["en.json"] = enDupes

  const missingKeys: Record<string, string[]> = {}
  const extraKeys: Record<string, string[]> = {}
  const emptyValues: Record<string, string[]> = {}
  const placeholderMismatches: Array<{ file: string; key: string; expected: string[]; actual: string[] }> = []

  const localeFiles = readdirSync(pkg.localesDir)
    .filter((f) => f.endsWith(".json") && f !== "en.json")
    .sort()

  for (const file of localeFiles) {
    const raw = readFileSync(join(pkg.localesDir, file), "utf8")
    const dupes = findDuplicateJsonKeys(raw)
    if (dupes.length > 0) duplicateKeys[file] = dupes

    const map = flattenKeys(JSON.parse(raw) as Record<string, unknown>)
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

  const usedKeySuffixes = new Set<string>()
  const missingCodeRefs = new Map<string, string[]>()
  const nsPrefix = new RegExp(`^${pkg.namespace}\\.`)
  const allEnSuffixes = new Set(Array.from(enKeys.keys()).map((k) => k.replace(nsPrefix, "")))
  const keyRefRegex = /\b(?:t|lookupDefaultMessage)\(\s*["']([a-zA-Z0-9_.-]+)["']/g
  const hephRefRegex = /\bth\(\s*["']([a-zA-Z0-9_.-]+)["']/g

  for (const dir of pkg.scanDirs) {
    for (const file of walkSourceFiles(dir)) {
      const content = readFileSync(file, "utf8")
      let match: RegExpExecArray | null
      keyRefRegex.lastIndex = 0
      while ((match = keyRefRegex.exec(content)) !== null) {
        const ref = match[1]!
        usedKeySuffixes.add(ref)
        if (ref.includes(".") && !allEnSuffixes.has(ref)) {
          const list = missingCodeRefs.get(ref) ?? []
          list.push(relative(ROOT, file))
          missingCodeRefs.set(ref, list)
        }
      }
      if (pkg.name !== "Hephaestus") {
        hephRefRegex.lastIndex = 0
        while ((match = hephRefRegex.exec(content)) !== null) {
          const ref = match[1]!
          if (ref.includes(".") && !allHephaestusSuffixes.has(ref)) {
            const list = missingCodeRefs.get(`hephaestus.${ref}`) ?? []
            list.push(relative(ROOT, file))
            missingCodeRefs.set(`hephaestus.${ref}`, list)
          }
        }
      }
    }
  }

  // Also count dynamic template calls like `t(\`userMenu.positions.${pos}\`)`
  for (const dir of pkg.scanDirs) {
    for (const file of walkSourceFiles(dir)) {
      const content = readFileSync(file, "utf8")
      const dynRegex = /\bt\(\s*`([a-zA-Z0-9_.-]+)\.\$\{/g
      let m: RegExpExecArray | null
      while ((m = dynRegex.exec(content)) !== null) {
        const prefix = `${m[1]}.`
        for (const k of allEnSuffixes) {
          if (k.startsWith(prefix)) usedKeySuffixes.add(k)
        }
      }
    }
  }

  const unusedKeys = Array.from(allEnSuffixes)
    .filter((k) => !usedKeySuffixes.has(k))
    .sort()

  return {
    name: pkg.name,
    namespace: pkg.namespace,
    localesChecked: localeFiles.length + 1,
    totalKeysInEn: enKeys.size,
    duplicateKeyFiles: Object.keys(duplicateKeys).length,
    missingKeyFiles: Object.keys(missingKeys).length,
    extraKeyFiles: Object.keys(extraKeys).length,
    emptyValueFiles: Object.keys(emptyValues).length,
    placeholderMismatchCount: placeholderMismatches.length,
    missingCodeRefCount: missingCodeRefs.size,
    unusedKeyCount: unusedKeys.length,
    duplicateKeys,
    missingKeys,
    extraKeys,
    emptyValues,
    placeholderMismatches,
    missingCodeRefs: Object.fromEntries(missingCodeRefs),
    unusedKeys,
  }
}

const reports = PACKAGES.map(checkPackage)

let hasError = false
for (const r of reports) {
  if (
    r.duplicateKeyFiles > 0 ||
    r.missingKeyFiles > 0 ||
    r.extraKeyFiles > 0 ||
    r.emptyValueFiles > 0 ||
    r.placeholderMismatchCount > 0 ||
    r.missingCodeRefCount > 0 ||
    (strictUnused && r.unusedKeyCount > 0)
  ) {
    hasError = true
  }
}

if (jsonMode) {
  console.log(JSON.stringify({ packages: reports, hasError }, null, 2))
} else {
  const totalFiles = reports.reduce((s, r) => s + r.localesChecked, 0)
  console.log(`Checked ${reports.length} packages (${totalFiles} total locale files)`)
  for (const r of reports) {
    const issues =
      r.duplicateKeyFiles + r.missingKeyFiles + r.extraKeyFiles + r.emptyValueFiles + r.placeholderMismatchCount + r.missingCodeRefCount
    const badge = issues === 0 ? "OK" : "FAIL"
    console.log(
      `  [${badge}] ${r.name.padEnd(11)} (${r.localesChecked} locales, ${String(r.totalKeysInEn).padStart(3)} keys)  dup=${r.duplicateKeyFiles} miss=${r.missingKeyFiles} extra=${r.extraKeyFiles} empty=${r.emptyValueFiles} ph=${r.placeholderMismatchCount} refs=${r.missingCodeRefCount} unused=${r.unusedKeyCount}`
    )
    if (r.missingCodeRefCount > 0) {
      console.log(`         missing code refs: ${Object.keys(r.missingCodeRefs).join(", ")}`)
    }
    if (r.missingKeyFiles > 0) {
      console.log(`         missing key files: ${Object.keys(r.missingKeys).slice(0, 5).join(", ")}`)
    }
  }
}

process.exit(hasError ? 1 : 0)
