/**
 * Build-time Reliquary Component & TypeScript Prop Registry Generator.
 *
 * Scans Hephaestus and every `<App>/Lib` package without relying on TS's JS
 * Compiler API (since this workspace uses native TypeScript 7.1.2).
 *
 * Emits: Reliquary/Lib/src/registry/generated-manifest.ts
 *
 * Usage:
 *   bun scripts/generate-reliquary-registry.ts
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { dirname, extname, join, relative, resolve } from "node:path"

export type GeneratedPropKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "color"
  | "icon"
  | "slot"
  | "event"
  | "array"
  | "object"
  | "json"

export interface GeneratedPropSchema {
  name: string
  label: string
  kind: GeneratedPropKind
  rawType: string
  required?: boolean
  options?: Array<string | number>
  defaultValue?: unknown
  description?: string
  isHtml?: boolean
  itemKind?: GeneratedPropKind
  itemOptions?: Array<string | number>
  fields?: GeneratedPropSchema[]
}

export interface GeneratedDefaultChild {
  type: string
  props?: Record<string, unknown>
  children?: Array<string | GeneratedDefaultChild>
}

export interface GeneratedComponentEntry {
  key: string
  name: string
  label: string
  sourceApp: string
  packageName: string
  exportSubpath: string
  category: string
  description: string
  icon: string
  isProvider: boolean
  acceptsChildren: boolean
  textContent: boolean
  compoundParent?: string
  defaultProps?: Record<string, unknown>
  defaultChildren?: Array<string | GeneratedDefaultChild>
  props: GeneratedPropSchema[]
}

const ROOT_DIR = resolve(import.meta.dir, "..")
const OUTPUT_FILE = join(ROOT_DIR, "Reliquary", "Lib", "src", "registry", "generated-manifest.ts")

interface PackageScanTarget {
  sourceApp: string
  packageName: string
  rootDir: string
  entryFiles: Array<{ file: string; exportSubpath: string }>
  ignoreExportFiles?: RegExp[]
}

const EXCLUDED_EXACT_NAMES = new Set([
  "Clipboard",
  "Color",
  "String",
  "LazyIcon",
  "AlertBusContext",
  "AvatarContext",
  "ButtonGroupContext",
  "CarouselContext",
  "CollapsibleContext",
  "DialogContext",
  "DropdownContext",
  "DropdownRadioContext",
  "DropdownSubContext",
  "InputCodeContext",
  "PopoverContext",
  "ProgressContext",
  "SelectContext",
  "SheetContext",
  "SidebarContext",
  "AppSidebarNavigationContext",
  "TabsContext",
  "TabsListContext",
  "TooltipContext",
  "TooltipProviderContext",
  "AppContext",
  "EleuthiaContext",
  "AkaromiVaultContext",
  "Reliquary",
  "ReliquaryEditor",
  "ReliquaryCanvas",
  "ReliquaryNodeErrorBoundary",
  "ReliquaryProviderHost",
  "ReliquaryRuntimeProvider",
])

const EXCLUDED_NAME_PATTERNS = [
  /^Icon[A-Z]/,
  /Variants$/,
  /Context$/,
  /^DEFAULT_/,
  /^COMPONENT_/,
  /^COLOR_/,
  /^FLAG_/,
  /^IRIS_/,
  /^LOCALE_/,
  /^SUPPORTED_/,
  /^NUMBER_/,
  /^NUMBERING_/,
  /^CALENDAR_/,
  /^HEPHAESTUS_/,
  /^TAP_/,
  /^DRAG_/,
  /^SPRING_/,
  /^DECELERATION_/,
  /^RUBBERBAND_/,
  /^CAROUSEL_ITEM_BASIS_/,
  /^KIROSHI_CATEGORIES$/,
  /^PASSWORD_/,
  /^APP_ID$/,
  /^TARGET_APP_HEADER$/,
  /^ELEUTHIA_/,
  /^AKAROMI_/,
  /^URI_MATCH_/,
  /^RELIQUARY_/,
  /^GENERATED_/,
  /I18n$/,
]

const HTML_PROP_NAMES = new Set([
  "className",
  "id",
  "style",
  "tabIndex",
  "title",
  "role",
  "dir",
  "lang",
  "hidden",
  "draggable",
  "spellCheck",
  "autoFocus",
  "slot",
  "key",
  "ref",
])

// ---------------------------------------------------------------------------
// File resolution & caching
// ---------------------------------------------------------------------------

const fileContentCache = new Map<string, string>()

function readCached(filePath: string): string {
  let content = fileContentCache.get(filePath)
  if (content === undefined) {
    content = readFileSync(filePath, "utf8")
    fileContentCache.set(filePath, content)
  }
  return content
}

function resolveModulePath(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null
  const base = resolve(dirname(fromFile), specifier)
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ]
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile()) {
      return c
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Lightweight comment / brace helpers
// ---------------------------------------------------------------------------

function stripComments(source: string): string {
  let out = ""
  let i = 0
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      out += ch
      i++
      while (i < source.length) {
        const c = source[i]!
        out += c
        if (c === "\\" && i + 1 < source.length) {
          out += source[i + 1]!
          i += 2
          continue
        }
        i++
        if (c === quote) break
      }
      continue
    }
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n"
        i++
      }
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

function findMatchingBrace(source: string, openIndex: number, openChar = "{", closeChar = "}"): number {
  let depth = 0
  let i = openIndex
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      i++
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        const c = source[i]!
        i++
        if (c === quote) break
      }
      continue
    }
    if (ch === openChar) depth++
    else if (ch === closeChar) {
      depth--
      if (depth === 0) return i
    }
    i++
  }
  return -1
}

function splitTopLevel(input: string, delimiter: string): string[] {
  const parts: string[] = []
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let depthAngle = 0
  let start = 0
  let i = 0
  while (i < input.length) {
    const ch = input[i]!
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch
      i++
      while (i < input.length) {
        if (input[i] === "\\") {
          i += 2
          continue
        }
        const c = input[i]!
        i++
        if (c === quote) break
      }
      continue
    }
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1)
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === "<") depthAngle++
    else if (ch === ">" && input[i - 1] !== "=") depthAngle = Math.max(0, depthAngle - 1)
    else if (
      ch === delimiter &&
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0 &&
      depthAngle === 0
    ) {
      parts.push(input.slice(start, i))
      start = i + 1
    }
    i++
  }
  parts.push(input.slice(start))
  return parts
}

function humanizeLabel(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/^./, (s) => s.toUpperCase())
}

// ---------------------------------------------------------------------------
// Export discovery
// ---------------------------------------------------------------------------

interface ExportSymbolInfo {
  name: string
  originalName: string
  file: string
  exportSubpath: string
}

function collectValueExports(
  entryFile: string,
  exportSubpath: string,
  ignorePatterns: RegExp[] = [],
  visited = new Set<string>(),
): Map<string, ExportSymbolInfo> {
  const result = new Map<string, ExportSymbolInfo>()
  if (visited.has(entryFile) || !existsSync(entryFile)) return result
  visited.add(entryFile)

  if (ignorePatterns.some((re) => re.test(entryFile.replace(/\\/g, "/")))) {
    return result
  }

  const clean = stripComments(readCached(entryFile))

  // export { Foo, Bar as Baz, type X } from "./mod"
  const reExportNamed = /export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g
  let m: RegExpExecArray | null
  while ((m = reExportNamed.exec(clean)) !== null) {
    const specList = m[1]!
    const target = resolveModulePath(entryFile, m[2]!)
    if (!target) continue
    if (ignorePatterns.some((re) => re.test(target.replace(/\\/g, "/")))) continue
    for (const rawItem of specList.split(",")) {
      const item = rawItem.trim()
      if (!item || item.startsWith("type ")) continue
      const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/)
      const orig = asMatch ? asMatch[1]! : item
      const exported = asMatch ? asMatch[2]! : item
      const resolvedFile = traceDefinitionFile(target, orig) ?? target
      result.set(exported, { name: exported, originalName: orig, file: resolvedFile, exportSubpath })
    }
  }

  // export * from "./mod"
  const reExportAll = /export\s*\*\s*from\s*["']([^"']+)["']/g
  while ((m = reExportAll.exec(clean)) !== null) {
    const target = resolveModulePath(entryFile, m[1]!)
    if (!target) continue
    if (ignorePatterns.some((re) => re.test(target.replace(/\\/g, "/")))) continue
    const sub = collectValueExports(target, exportSubpath, ignorePatterns, visited)
    for (const [k, v] of sub) {
      if (!result.has(k)) result.set(k, v)
    }
  }

  // Direct exports inside the file
  const directFn = /export\s+(?:default\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  while ((m = directFn.exec(clean)) !== null) {
    const name = m[1]!
    if (!result.has(name)) {
      result.set(name, { name, originalName: name, file: entryFile, exportSubpath })
    }
  }
  const directConst = /export\s+(?:const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g
  while ((m = directConst.exec(clean)) !== null) {
    const name = m[1]!
    if (!result.has(name)) {
      result.set(name, { name, originalName: name, file: entryFile, exportSubpath })
    }
  }

  return result
}

function traceDefinitionFile(file: string, symbolName: string, visited = new Set<string>()): string | null {
  if (visited.has(file) || !existsSync(file)) return null
  visited.add(file)
  const clean = stripComments(readCached(file))

  const defRegex = new RegExp(
    `(?:export\\s+)?(?:function|const|let|var|class)\\s+${symbolName}\\b`,
  )
  if (defRegex.test(clean)) return file

  // Check re-exports
  const reExportNamed = /export\s*\{([^}]*)\}\s*from\s*["']([^"']+)["']/g
  let m: RegExpExecArray | null
  while ((m = reExportNamed.exec(clean)) !== null) {
    for (const rawItem of m[1]!.split(",")) {
      const item = rawItem.trim()
      if (!item || item.startsWith("type ")) continue
      const asMatch = item.match(/^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/)
      const orig = asMatch ? asMatch[1]! : item
      const exported = asMatch ? asMatch[2]! : item
      if (exported === symbolName) {
        const target = resolveModulePath(file, m[2]!)
        if (target) {
          const traced = traceDefinitionFile(target, orig, visited)
          if (traced) return traced
        }
      }
    }
  }

  const reExportAll = /export\s*\*\s*from\s*["']([^"']+)["']/g
  while ((m = reExportAll.exec(clean)) !== null) {
    const target = resolveModulePath(file, m[1]!)
    if (target) {
      const traced = traceDefinitionFile(target, symbolName, visited)
      if (traced) return traced
    }
  }
  return null
}

function isProbablyReactComponent(info: ExportSymbolInfo): boolean {
  const { name, originalName, file } = info
  if (!/^[A-Z][A-Za-z0-9]*$/.test(name)) return false
  if (EXCLUDED_EXACT_NAMES.has(name)) return false
  if (EXCLUDED_NAME_PATTERNS.some((re) => re.test(name))) return false
  if (name === name.toUpperCase() && name.length > 2) return false
  if (!file.endsWith(".tsx") && !file.endsWith(".ts")) return false
  const clean = stripComments(readCached(file))

  // Must either live in a .tsx file or be referenced as a React component / forwardRef / memo / createContext provider
  if (file.endsWith(".tsx")) {
    // Exclude plain classes / non-component helpers exported from .tsx if they have no JSX/React signature
    const classMatch = new RegExp(`(?:export\\s+)?class\\s+${originalName}\\b`).test(clean)
    if (classMatch && !/extends\s+(?:React\.)?(?:Component|PureComponent)/.test(clean)) return false
    // Ensure not a plain object literal constant without component markers
    const constObj = new RegExp(`(?:export\\s+)?const\\s+${originalName}\\s*=\\s*\\{`).test(clean)
    if (constObj && !new RegExp(`const\\s+${originalName}\\s*[:=][^;\\n]*(?:FC|FunctionComponent|forwardRef|memo)`).test(clean)) {
      return false
    }
    return true
  }

  // .ts files only if explicitly typed as React component or forwardRef/memo/lazy
  const tsComp = new RegExp(
    `(?:export\\s+)?const\\s+${originalName}\\s*(?::\\s*(?:React\\.)?(?:FC|FunctionComponent|ComponentType|ForwardRefExoticComponent|MemoExoticComponent)|=\\s*(?:React\\.)?(?:forwardRef|memo|lazy)\\s*\\()`,
  )
  return tsComp.test(clean)
}

// ---------------------------------------------------------------------------
// Type / Props extraction
// ---------------------------------------------------------------------------

interface PackageTypeIndex {
  typeAliases: Map<string, { file: string; expr: string }>
  interfaces: Map<string, { file: string; extendsList: string[]; body: string }>
  constUnions: Map<string, Array<string | number>>
  cvaVariants: Map<string, Map<string, Array<string | number>>>
}

function buildPackageTypeIndex(rootDir: string): PackageTypeIndex {
  const index: PackageTypeIndex = {
    typeAliases: new Map(),
    interfaces: new Map(),
    constUnions: new Map(),
    cvaVariants: new Map(),
  }

  const walk = (dir: string) => {
    if (!existsSync(dir)) return
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "dist" || entry === ".next" || entry === "test" || entry === "tests") {
        continue
      }
      const full = join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
        indexFileTypes(full, index)
      }
    }
  }

  walk(join(rootDir, "src"))
  return index
}

function indexFileTypes(file: string, index: PackageTypeIndex) {
  const clean = stripComments(readCached(file))

  // interface Foo extends Bar, Baz { ... }
  const ifaceRe = /(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:<[^>]*>)?(?:\s+extends\s+([^{]+))?\s*\{/g
  let m: RegExpExecArray | null
  while ((m = ifaceRe.exec(clean)) !== null) {
    const name = m[1]!
    const extendsRaw = m[2]?.trim() ?? ""
    const openIdx = clean.indexOf("{", m.index + m[0].length - 1)
    const closeIdx = findMatchingBrace(clean, openIdx, "{", "}")
    if (closeIdx === -1) continue
    const body = clean.slice(openIdx + 1, closeIdx)
    const extendsList = extendsRaw ? splitTopLevel(extendsRaw, ",").map((s) => s.trim()).filter(Boolean) : []
    if (!index.interfaces.has(name)) {
      index.interfaces.set(name, { file, extendsList, body })
    }
  }

  // type Foo = ...
  const typeRe = /(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:<[^>]*>)?\s*=\s*/g
  while ((m = typeRe.exec(clean)) !== null) {
    const name = m[1]!
    const start = m.index + m[0].length
    const expr = readTypeExpression(clean, start).trim()
    if (expr && !index.typeAliases.has(name)) {
      index.typeAliases.set(name, { file, expr })
    }
  }

  // const FOO = ["a", "b"] as const
  const constArrRe = /(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\[([^\]]+)\]\s*as\s+const/g
  while ((m = constArrRe.exec(clean)) !== null) {
    const name = m[1]!
    const items = splitTopLevel(m[2]!, ",")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const strMatch = s.match(/^["']([^"']*)["']$/)
        if (strMatch) return strMatch[1]!
        if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s)
        return null
      })
      .filter((v): v is string | number => v !== null)
    if (items.length > 0 && !index.constUnions.has(name)) {
      index.constUnions.set(name, items)
    }
  }

  // const buttonVariants = cva("...", { variants: { variant: { primary: "...", ... } } })
  const cvaRe = /(?:export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*cva\s*\(/g
  while ((m = cvaRe.exec(clean)) !== null) {
    const varName = m[1]!
    const openParen = clean.indexOf("(", m.index)
    const closeParen = findMatchingBrace(clean, openParen, "(", ")")
    if (closeParen === -1) continue
    const callBody = clean.slice(openParen + 1, closeParen)
    const variantsMatch = callBody.match(/\bvariants\s*:\s*\{/)
    if (!variantsMatch || variantsMatch.index === undefined) continue
    const vOpen = callBody.indexOf("{", variantsMatch.index)
    const vClose = findMatchingBrace(callBody, vOpen, "{", "}")
    if (vClose === -1) continue
    const vBody = callBody.slice(vOpen + 1, vClose)
    const variantMap = new Map<string, Array<string | number>>()
    const keyRe = /([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*\{/g
    let km: RegExpExecArray | null
    while ((km = keyRe.exec(vBody)) !== null) {
      const kName = km[1]!
      const kOpen = vBody.indexOf("{", km.index)
      const kClose = findMatchingBrace(vBody, kOpen, "{", "}")
      if (kClose === -1) continue
      const inner = vBody.slice(kOpen + 1, kClose)
      const optionKeys: Array<string | number> = []
      const optParts = splitTopLevel(inner, ",")
      for (const p of optParts) {
        const trimmed = p.trim()
        const om = trimmed.match(/^(?:["']([^"']+)["']|([A-Za-z0-9_$-]+))\s*:/)
        if (om) {
          const val = om[1] ?? om[2]!
          if (val === "true" || val === "false") continue
          if (/^\d+$/.test(val)) optionKeys.push(Number(val))
          else optionKeys.push(val)
        }
      }
      if (optionKeys.length > 0) {
        variantMap.set(kName, optionKeys)
      }
      keyRe.lastIndex = kClose + 1
    }
    if (variantMap.size > 0) {
      index.cvaVariants.set(varName, variantMap)
    }
  }
}

function readTypeExpression(source: string, start: number): string {
  let i = start
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let depthAngle = 0
  while (i < source.length) {
    const ch = source[i]!
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch
      i++
      while (i < source.length) {
        if (source[i] === "\\") {
          i += 2
          continue
        }
        const c = source[i]!
        i++
        if (c === q) break
      }
      continue
    }
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1)
    else if (ch === "{") depthBrace++
    else if (ch === "}") {
      if (depthBrace === 0) break
      depthBrace--
    } else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === "<") depthAngle++
    else if (ch === ">" && source[i - 1] !== "=") depthAngle = Math.max(0, depthAngle - 1)
    else if (
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0 &&
      depthAngle === 0
    ) {
      if (ch === ";") break
      if (ch === "\n") {
        // Continue if next non-space line starts with |, &, ?, :, or extends
        const rest = source.slice(i + 1).trimStart()
        if (!rest || (!rest.startsWith("|") && !rest.startsWith("&") && !rest.startsWith("?") && !rest.startsWith(":"))) {
          // Also continue if previous non-space ended with |, &, =, or {
          const prev = source.slice(start, i).trimEnd()
          if (!prev.endsWith("|") && !prev.endsWith("&") && !prev.endsWith(",") && !prev.endsWith("{")) {
            break
          }
        }
      }
    }
    i++
  }
  return source.slice(start, i)
}

function parseObjectBodyMembers(body: string): Array<{ name: string; optional: boolean; type: string }> {
  const members: Array<{ name: string; optional: boolean; type: string }> = []
  let i = 0
  let depthParen = 0
  let depthBrace = 0
  let depthBracket = 0
  let depthAngle = 0
  let start = 0

  const flush = (end: number) => {
    const raw = body.slice(start, end).trim()
    start = end + 1
    if (!raw || raw.startsWith("[")) return
    const m = raw.match(/^(?:readonly\s+)?(?:["']([^"']+)["']|([A-Za-z_$][A-Za-z0-9_$]*))(\?)?\s*:\s*([\s\S]+)$/)
    if (!m) return
    const name = m[1] ?? m[2]!
    const optional = Boolean(m[3])
    const type = m[4]!.trim().replace(/[;,]+$/, "")
    members.push({ name, optional, type })
  }

  while (i < body.length) {
    const ch = body[i]!
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch
      i++
      while (i < body.length) {
        if (body[i] === "\\") {
          i += 2
          continue
        }
        const c = body[i]!
        i++
        if (c === q) break
      }
      continue
    }
    if (ch === "(") depthParen++
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1)
    else if (ch === "{") depthBrace++
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1)
    else if (ch === "[") depthBracket++
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1)
    else if (ch === "<") depthAngle++
    else if (ch === ">" && body[i - 1] !== "=") depthAngle = Math.max(0, depthAngle - 1)
    else if (
      depthParen === 0 &&
      depthBrace === 0 &&
      depthBracket === 0 &&
      depthAngle === 0 &&
      (ch === ";" || ch === "\n" || ch === ",")
    ) {
      if (ch === "\n") {
        // Check if current statement actually has a colon and next line doesn't continue a union/intersection
        const cur = body.slice(start, i).trim()
        const rest = body.slice(i + 1).trimStart()
        if (!cur || rest.startsWith("|") || rest.startsWith("&") || cur.endsWith("|") || cur.endsWith("&") || cur.endsWith(":")) {
          i++
          continue
        }
      }
      flush(i)
    }
    i++
  }
  flush(body.length)
  return members
}

function classifyType(
  rawType: string,
  propName: string,
  index: PackageTypeIndex,
  depth = 0,
  seen = new Set<string>(),
): {
  kind: GeneratedPropKind
  options?: Array<string | number>
  itemKind?: GeneratedPropKind
  itemOptions?: Array<string | number>
  fields?: GeneratedPropSchema[]
} {
  if (depth > 4) return { kind: "json" }
  const t = rawType.trim().replace(/^\(([\s\S]*)\)$/, "$1").trim()

  // Events
  if (/^on[A-Z]/.test(propName) || /=>/.test(t) || /^(?:React\.)?(?:Mouse|Change|Form|Focus|Keyboard|Pointer)EventHandler\b/.test(t)) {
    return { kind: "event" }
  }

  // Strip | undefined | null for classification
  const rawUnionParts = splitTopLevel(t, "|")
    .map((p) => p.trim())
    .filter((p) => p && p !== "undefined" && p !== "null")

  // Flatten named union type aliases (e.g. "none" | PriorityColor -> "none" | "low" | "medium" | "high" | "ultra")
  const unionParts: string[] = []
  for (const part of rawUnionParts) {
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part) && !seen.has(part) && index.typeAliases.has(part)) {
      const aliasExpr = index.typeAliases.get(part)!.expr.trim()
      if (aliasExpr.includes("|") || /^["']/.test(aliasExpr)) {
        const subSeen = new Set(seen)
        subSeen.add(part)
        const subClass = classifyType(aliasExpr, propName, index, depth + 1, subSeen)
        if (subClass.kind === "enum" && subClass.options) {
          for (const opt of subClass.options) {
            unionParts.push(typeof opt === "string" ? JSON.stringify(opt) : String(opt))
          }
          continue
        }
      }
    }
    unionParts.push(part)
  }

  const effective = unionParts.length === 1 ? unionParts[0]! : t

  // Icon / Color heuristics
  if (/(?:^icon$|[A-Z]Icon$|IconName$)/.test(propName) && !/ReactNode|ReactElement/.test(t)) {
    if (effective === "string" || unionParts.every((p) => /^["']/.test(p) || p === "string")) {
      return { kind: "icon" }
    }
  }
  if (/(?:^color$|[A-Z]Color$|BgColor$|TextColor$)/.test(propName) && effective === "string") {
    return { kind: "color" }
  }

  // Primitive direct matches
  if (effective === "boolean" || (unionParts.length === 2 && unionParts.every((p) => p === "true" || p === "false"))) {
    return { kind: "boolean" }
  }
  if (effective === "number") return { kind: "number" }
  if (effective === "string") return { kind: "string" }

  // React node / slot
  if (/^(?:React\.)?(?:ReactNode|ReactElement|JSX\.Element|Element)$/.test(effective) || unionParts.some((p) => /^(?:React\.)?(?:ReactNode|ReactElement)/.test(p))) {
    return { kind: "slot" }
  }

  // Literal union -> enum
  if (unionParts.length > 0 && unionParts.every((p) => /^["'][^"']*["']$/.test(p) || /^-?\d+(\.\d+)?$/.test(p))) {
    const options = unionParts.map((p) => {
      const sm = p.match(/^["']([^"']*)["']$/)
      return sm ? sm[1]! : Number(p)
    })
    return { kind: "enum", options }
  }

  // Mixed literal union with string fallback like "sm" | "lg" | (string & {})
  const literalOnly = unionParts.filter((p) => /^["'][^"']*["']$/.test(p) || /^-?\d+(\.\d+)?$/.test(p))
  if (literalOnly.length >= 2 && unionParts.length - literalOnly.length <= 1 && unionParts.every((p) => literalOnly.includes(p) || p === "string" || p === "(string & {})")) {
    const options = literalOnly.map((p) => {
      const sm = p.match(/^["']([^"']*)["']$/)
      return sm ? sm[1]! : Number(p)
    })
    return { kind: "enum", options }
  }

  // typeof FOO[number]
  const indexedConst = effective.match(/^\(?typeof\s+([A-Za-z_$][A-Za-z0-9_$]*)\)?\[number\]$/)
  if (indexedConst) {
    const vals = index.constUnions.get(indexedConst[1]!)
    if (vals) return { kind: "enum", options: vals }
  }

  // Array types
  const arrBracket = effective.match(/^(?:readonly\s+)?(.+)\[\]$/)
  const arrGeneric = effective.match(/^(?:Readonly)?Array<([\s\S]+)>$/)
  const elemType = arrBracket?.[1] ?? arrGeneric?.[1]
  if (elemType) {
    const inner = classifyType(elemType, "item", index, depth + 1, seen)
    return {
      kind: "array",
      itemKind: inner.kind,
      ...(inner.options ? { itemOptions: inner.options } : {}),
      ...(inner.fields ? { fields: inner.fields } : {}),
    }
  }

  // Inline object type
  if (effective.startsWith("{") && effective.endsWith("}")) {
    const body = effective.slice(1, -1)
    const members = parseObjectBodyMembers(body).slice(0, 16)
    const fields: GeneratedPropSchema[] = members.map((mem) => {
      const c = classifyType(mem.type, mem.name, index, depth + 1, seen)
      return {
        name: mem.name,
        label: humanizeLabel(mem.name),
        kind: c.kind,
        rawType: mem.type.slice(0, 80),
        ...(!mem.optional ? { required: true } : {}),
        ...(c.options ? { options: c.options } : {}),
        ...(c.itemKind ? { itemKind: c.itemKind } : {}),
        ...(c.itemOptions ? { itemOptions: c.itemOptions } : {}),
        ...(c.fields ? { fields: c.fields } : {}),
      }
    })
    return { kind: "object", fields }
  }

  // Record<string, ...>
  if (/^Record</.test(effective)) {
    return { kind: "object" }
  }

  // Alias / Interface resolution
  const simpleIdent = effective.match(/^([A-Za-z_$][A-Za-z0-9_$]*)$/)
  if (simpleIdent) {
    const id = simpleIdent[1]!
    if (!seen.has(id)) {
      const nextSeen = new Set(seen)
      nextSeen.add(id)
      const alias = index.typeAliases.get(id)
      if (alias) {
        return classifyType(alias.expr, propName, index, depth + 1, nextSeen)
      }
      const iface = index.interfaces.get(id)
      if (iface && depth < 2) {
        const props = collectPropsFromInterface(id, index, depth + 1, nextSeen)
        return { kind: "object", fields: props.slice(0, 16) }
      }
    }
  }

  // Date
  if (effective === "Date" || effective === "Date | string") {
    return { kind: "string" }
  }

  // Generic union containing string or number fallback
  if (unionParts.length > 1) {
    if (unionParts.every((p) => p === "string" || p === "number")) return { kind: "string" }
  }

  return { kind: "json" }
}

function collectPropsFromTypeExpr(
  expr: string,
  index: PackageTypeIndex,
  depth = 0,
  seen = new Set<string>(),
): GeneratedPropSchema[] {
  if (depth > 4) return []
  const map = new Map<string, GeneratedPropSchema>()
  const trimmedExpr = expr.trim()

  // Handle top-level union of object/interface prop types (e.g. ButtonAnchorProps | ButtonElementProps)
  const unionBranches = splitTopLevel(trimmedExpr, "|").map((s) => s.trim()).filter(Boolean)
  if (unionBranches.length > 1) {
    for (const branch of unionBranches) {
      for (const p of collectPropsFromTypeExpr(branch, index, depth + 1, seen)) {
        if (!map.has(p.name)) map.set(p.name, p)
      }
    }
    return Array.from(map.values())
  }

  const parts = splitTopLevel(trimmedExpr, "&")

  for (const rawPart of parts) {
    const part = rawPart.trim().replace(/^\(([\s\S]*)\)$/, "$1").trim()
    if (!part) continue

    // Skip standard huge React HTML attribute bases (we don't spam 200 DOM props)
    if (/^(?:React\.)?(?:HTMLAttributes|ButtonHTMLAttributes|InputHTMLAttributes|TextareaHTMLAttributes|SelectHTMLAttributes|AnchorHTMLAttributes|ImgHTMLAttributes|SVGProps|ComponentProps|ComponentPropsWithoutRef|ComponentPropsWithRef|ElementRef)/.test(part)) {
      continue
    }

    // Omit<Base, "k1" | "k2">
    const omitMatch = part.match(/^Omit<([\s\S]+),\s*([^>]+)>$/)
    if (omitMatch) {
      const baseProps = collectPropsFromTypeExpr(omitMatch[1]!, index, depth + 1, seen)
      const omitted = new Set(
        splitTopLevel(omitMatch[2]!, "|")
          .map((s) => s.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean),
      )
      for (const p of baseProps) {
        if (!omitted.has(p.name)) map.set(p.name, p)
      }
      continue
    }

    // Pick<Base, "k1" | "k2">
    const pickMatch = part.match(/^Pick<([\s\S]+),\s*([^>]+)>$/)
    if (pickMatch) {
      const baseProps = collectPropsFromTypeExpr(pickMatch[1]!, index, depth + 1, seen)
      const picked = new Set(
        splitTopLevel(pickMatch[2]!, "|")
          .map((s) => s.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean),
      )
      for (const p of baseProps) {
        if (picked.has(p.name)) map.set(p.name, p)
      }
      continue
    }

    // Partial<Base> / Required<Base>
    const wrapMatch = part.match(/^(?:Partial|Required|Readonly)<([\s\S]+)>$/)
    if (wrapMatch) {
      const baseProps = collectPropsFromTypeExpr(wrapMatch[1]!, index, depth + 1, seen)
      for (const p of baseProps) {
        map.set(p.name, p)
      }
      continue
    }

    // VariantProps<typeof fooVariants>
    const vpMatch = part.match(/^VariantProps<\s*typeof\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*>$/)
    if (vpMatch) {
      const cvaMap = index.cvaVariants.get(vpMatch[1]!)
      if (cvaMap) {
        for (const [k, options] of cvaMap) {
          map.set(k, {
            name: k,
            label: humanizeLabel(k),
            kind: "enum",
            rawType: options.map((o) => JSON.stringify(o)).join(" | "),
            options,
          })
        }
      }
      continue
    }

    // Inline object { ... }
    if (part.startsWith("{") && part.endsWith("}")) {
      for (const mem of parseObjectBodyMembers(part.slice(1, -1))) {
        if (mem.name === "children" || mem.name === "ref" || mem.name === "key") continue
        const c = classifyType(mem.type, mem.name, index, depth, seen)
        map.set(mem.name, {
          name: mem.name,
          label: humanizeLabel(mem.name),
          kind: c.kind,
          rawType: mem.type.slice(0, 100),
          ...(!mem.optional ? { required: true } : {}),
          ...(c.options ? { options: c.options } : {}),
          ...(c.itemKind ? { itemKind: c.itemKind } : {}),
          ...(c.itemOptions ? { itemOptions: c.itemOptions } : {}),
          ...(c.fields ? { fields: c.fields } : {}),
          ...(HTML_PROP_NAMES.has(mem.name) ? { isHtml: true } : {}),
        })
      }
      continue
    }

    // Named interface or type alias
    const ident = part.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:<.*>)?$/)
    if (ident) {
      const name = ident[1]!
      if (seen.has(name)) continue
      const nextSeen = new Set(seen)
      nextSeen.add(name)
      for (const p of collectPropsFromInterface(name, index, depth + 1, nextSeen)) {
        map.set(p.name, p)
      }
      const alias = index.typeAliases.get(name)
      if (alias) {
        for (const p of collectPropsFromTypeExpr(alias.expr, index, depth + 1, nextSeen)) {
          map.set(p.name, p)
        }
      }
    }
  }

  return Array.from(map.values())
}

function collectPropsFromInterface(
  name: string,
  index: PackageTypeIndex,
  depth = 0,
  seen = new Set<string>(),
): GeneratedPropSchema[] {
  if (depth > 4) return []
  const iface = index.interfaces.get(name)
  if (!iface) return []
  const map = new Map<string, GeneratedPropSchema>()
  for (const ext of iface.extendsList) {
    for (const p of collectPropsFromTypeExpr(ext, index, depth + 1, seen)) {
      map.set(p.name, p)
    }
  }
  for (const mem of parseObjectBodyMembers(iface.body)) {
    if (mem.name === "children" || mem.name === "ref" || mem.name === "key") continue
    const c = classifyType(mem.type, mem.name, index, depth, seen)
    map.set(mem.name, {
      name: mem.name,
      label: humanizeLabel(mem.name),
      kind: c.kind,
      rawType: mem.type.slice(0, 100),
      ...(!mem.optional ? { required: true } : {}),
      ...(c.options ? { options: c.options } : {}),
      ...(c.itemKind ? { itemKind: c.itemKind } : {}),
      ...(c.itemOptions ? { itemOptions: c.itemOptions } : {}),
      ...(c.fields ? { fields: c.fields } : {}),
      ...(HTML_PROP_NAMES.has(mem.name) ? { isHtml: true } : {}),
    })
  }
  return Array.from(map.values())
}

function detectAcceptsChildren(name: string, index: PackageTypeIndex, file: string, originalName: string): boolean {
  const propsTypeName = `${originalName}Props`
  const iface = index.interfaces.get(propsTypeName)
  if (iface && /\bchildren\s*\??\s*:/.test(iface.body)) return true
  const alias = index.typeAliases.get(propsTypeName)
  if (alias && /\bchildren\s*\??\s*:/.test(alias.expr)) return true
  if (iface && iface.extendsList.some((e) => /HTMLAttributes|ComponentProps/.test(e))) return true

  const clean = stripComments(readCached(file))
  if (new RegExp(`function\\s+${originalName}\\s*\\([^)]*\\bchildren\\b`).test(clean)) return true
  return false
}

// ---------------------------------------------------------------------------
// Parse curated metadata from Hephaestus/src/lib/component-registry.ts
// ---------------------------------------------------------------------------

interface CuratedMeta {
  label?: string
  category?: string
  description?: string
  icon?: string
  acceptsChildren?: boolean
  textContent?: boolean
  compoundParent?: string
  defaultProps?: Record<string, unknown>
  defaultChildren?: Array<string | GeneratedDefaultChild>
  props?: Map<string, { label?: string; kind?: string; options?: Array<string | number>; defaultValue?: unknown; description?: string }>
}

function parseHephaestusCuratedRegistry(): Map<string, CuratedMeta> {
  const map = new Map<string, CuratedMeta>()
  const file = join(ROOT_DIR, "Hephaestus", "src", "lib", "component-registry.ts")
  if (!existsSync(file)) return map
  const src = readCached(file)

  // Parse simpleSubcomponent("Name", "Label", "cat", "Parent", Comp, { ... })
  const simpleRe = /simpleSubcomponent\(\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']\s*,\s*["']([^"']+)["']/g
  let m: RegExpExecArray | null
  while ((m = simpleRe.exec(src)) !== null) {
    const [, name, label, category, parent] = m
    map.set(name!, {
      label,
      category,
      compoundParent: parent,
      description: `${parent} subcomponent`,
      icon: "IconPuzzle",
    })
  }

  // Parse full registry object literals: name: "Foo", ...
  const entryRe = /\{\s*name:\s*["']([^"']+)["']\s*,\s*label:\s*["']([^"']+)["']\s*,\s*category:\s*["']([^"']+)["']\s*,\s*description:\s*["']([^"']+)["']\s*,\s*icon:\s*["']([^"']+)["']/g
  while ((m = entryRe.exec(src)) !== null) {
    const openIdx = src.lastIndexOf("{", m.index)
    const closeIdx = findMatchingBrace(src, openIdx, "{", "}")
    const block = closeIdx > openIdx ? src.slice(openIdx, closeIdx + 1) : ""
    const [, name, label, category, description, icon] = m
    const acceptsMatch = block.match(/\bacceptsChildren\s*:\s*(true|false)/)
    const textMatch = block.match(/\btextContent\s*:\s*(true|false)/)
    const parentMatch = block.match(/\bcompoundParent\s*:\s*["']([^"']+)["']/)
    const existing = map.get(name!) ?? {}
    map.set(name!, {
      ...existing,
      label,
      category,
      description,
      icon,
      ...(acceptsMatch ? { acceptsChildren: acceptsMatch[1] === "true" } : {}),
      ...(textMatch ? { textContent: textMatch[1] === "true" } : {}),
      ...(parentMatch ? { compoundParent: parentMatch[1] } : {}),
    })
  }

  return map
}

// ---------------------------------------------------------------------------
// Discover scan targets across the monorepo
// ---------------------------------------------------------------------------

function buildTargets(): PackageScanTarget[] {
  const targets: PackageScanTarget[] = [
    {
      sourceApp: "hephaestus",
      packageName: "@NamelessLiberty/hephaestus",
      rootDir: join(ROOT_DIR, "Hephaestus"),
      entryFiles: [{ file: join(ROOT_DIR, "Hephaestus", "src", "index.ts"), exportSubpath: "." }],
      ignoreExportFiles: [/\/src\/icons\//],
    },
  ]

  for (const entry of readdirSync(ROOT_DIR)) {
    if (entry === "template" || entry === "Hephaestus" || entry === "packages" || entry === "node_modules") continue
    const libDir = join(ROOT_DIR, entry, "Lib")
    const pkgJsonPath = join(libDir, "package.json")
    const indexPath = join(libDir, "src", "index.ts")
    if (!existsSync(pkgJsonPath) || !existsSync(indexPath)) continue

    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8")) as { name?: string }
    if (!pkgJson.name) continue

    const entryFiles: Array<{ file: string; exportSubpath: string }> = [
      { file: indexPath, exportSubpath: "." },
    ]
    const reactEntry = join(libDir, "src", "react.tsx")
    if (existsSync(reactEntry)) {
      entryFiles.push({ file: reactEntry, exportSubpath: "./react" })
    }

    targets.push({
      sourceApp: entry.toLowerCase(),
      packageName: pkgJson.name,
      rootDir: libDir,
      entryFiles,
    })
  }

  return targets
}

// ---------------------------------------------------------------------------
// Main generation
// ---------------------------------------------------------------------------

function inferCategory(sourceApp: string, name: string, isProvider: boolean): string {
  if (isProvider) return "providers"
  if (sourceApp !== "hephaestus") return `app:${sourceApp}`
  if (/^(Grid|Stack|Flex|Resizable|DualPane|ScrollContainer|Separator|AspectRatio)/.test(name)) return "layout"
  if (/^(Text|Header|Label|Kbd|Markdown|TextDecode|NumberOdometer)/.test(name)) return "typography"
  if (/^(Button|Toggle|Input|Password|Textarea|Select|NativeSelect|Combobox|Checkbox|Radio|Switch|Slider|Calendar|ColorSelector|IconSelector|LanguageSelector|SearchBar|TokenizedSearch|MultiSelect|Form|Field|Questionnaire)/.test(name)) return "inputs"
  if (/^(Alert|Badge|Progress|Skeleton|Spinner|Empty|Toast|Marker|Redacted)/.test(name)) return "feedback"
  if (/^(Dialog|Sheet|Drawer|Popover|Tooltip|HoverCard|Dropdown|ContextMenu|Command|Collapsible|Accordion)/.test(name)) return "overlays"
  if (/^(Tabs|Breadcrumb|Pagination|Sidebar|AppSidebar|Dock|RadialMenu)/.test(name)) return "navigation"
  if (/^(Image|Avatar|Banner|ProfileBanner|Flag|Iris|Carousel|MediaPlayer|Video|Audio)/.test(name)) return "media"
  if (/^(Chart|DataTable|Table|CodeBlock|CopyButton|RichLink|Attachment)/.test(name)) return "data"
  if (/^(Message|Bubble|SwipeActions|DragLift)/.test(name)) return "messaging"
  return "display"
}

function main() {
  const curated = parseHephaestusCuratedRegistry()
  const targets = buildTargets()
  const entries: GeneratedComponentEntry[] = []
  const seenKeys = new Set<string>()
  const appStats = new Map<string, number>()

  for (const target of targets) {
    const typeIndex = buildPackageTypeIndex(target.rootDir)
    const exportedMap = new Map<string, ExportSymbolInfo>()
    for (const ef of target.entryFiles) {
      const sub = collectValueExports(ef.file, ef.exportSubpath, target.ignoreExportFiles)
      for (const [k, v] of sub) {
        if (!exportedMap.has(k)) exportedMap.set(k, v)
      }
    }

    let appCount = 0
    for (const info of exportedMap.values()) {
      if (!isProbablyReactComponent(info)) continue
      const isProvider = /Provider$/.test(info.name)
      const propsTypeName = `${info.originalName}Props`
      const extractedProps = (
        collectPropsFromInterface(propsTypeName, typeIndex).length > 0
          ? collectPropsFromInterface(propsTypeName, typeIndex)
          : typeIndex.typeAliases.has(propsTypeName)
            ? collectPropsFromTypeExpr(typeIndex.typeAliases.get(propsTypeName)!.expr, typeIndex)
            : []
      ).filter((p) => p.name !== "ref" && p.name !== "key")

      // Prefer explicit props from VariantProps when a union alias failed to enumerate
      const variantRef = typeIndex.cvaVariants.get(`${info.originalName[0]!.toLowerCase()}${info.originalName.slice(1)}Variants`)
      if (variantRef) {
        for (const [k, options] of variantRef) {
          if (!extractedProps.some((p) => p.name === k)) {
            extractedProps.unshift({
              name: k,
              label: humanizeLabel(k),
              kind: "enum",
              rawType: options.map((o) => JSON.stringify(o)).join(" | "),
              options,
            })
          }
        }
      }

      // Always keep common className/id as collapsible HTML props
      const hasClassName = extractedProps.some((p) => p.name === "className")
      const finalProps: GeneratedPropSchema[] = [
        ...extractedProps,
        ...(hasClassName
          ? []
          : [
              {
                name: "className",
                label: "Class Name",
                kind: "string" as const,
                rawType: "string",
                isHtml: true,
              },
            ]),
      ]

      const curatedMeta = target.sourceApp === "hephaestus" ? curated.get(info.name) : undefined
      const key =
        target.sourceApp === "hephaestus"
          ? info.name
          : `${target.sourceApp}:${info.name}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)

      const acceptsChildren =
        curatedMeta?.acceptsChildren ??
        (isProvider || detectAcceptsChildren(info.name, typeIndex, info.file, info.originalName))

      entries.push({
        key,
        name: info.name,
        label: curatedMeta?.label ?? humanizeLabel(info.name),
        sourceApp: target.sourceApp,
        packageName: target.packageName,
        exportSubpath: info.exportSubpath,
        category: curatedMeta?.category ?? inferCategory(target.sourceApp, info.name, isProvider),
        description:
          curatedMeta?.description ??
          (isProvider
            ? `Context provider from ${target.packageName}`
            : `${info.name} from ${target.packageName}`),
        icon: curatedMeta?.icon ?? "IconPuzzle",
        isProvider,
        acceptsChildren,
        textContent: curatedMeta?.textContent ?? /^(Text|Header|Button|Badge|Label|CardTitle|CardDescription|DialogTitle|DialogDescription|SheetTitle|SheetDescription|TabsTrigger|AccordionTrigger|FieldLabel|FieldTitle|FieldDescription|EmptyTitle|EmptyDescription|AlertHeader|AlertBody|Kbd|BreadcrumbLink|BreadcrumbPage|DropdownItem|DropdownLabel|SelectItem|SelectLabel|CodeBlockTitle)$/.test(info.name),
        ...(curatedMeta?.compoundParent ? { compoundParent: curatedMeta.compoundParent } : {}),
        props: finalProps,
      })
      appCount++
    }
    if (appCount > 0) {
      appStats.set(target.sourceApp, appCount)
    }
  }

  entries.sort((a, b) => a.sourceApp.localeCompare(b.sourceApp) || a.name.localeCompare(b.name))

  const statsObj = Object.fromEntries(Array.from(appStats.entries()).sort((a, b) => a[0].localeCompare(b[0])))

  const output = `// AUTO-GENERATED by scripts/generate-reliquary-registry.ts
// Do not edit manually. Run \`bun run reliquary:codegen\` to regenerate.

export type GeneratedPropKind =
  | "string"
  | "number"
  | "boolean"
  | "enum"
  | "color"
  | "icon"
  | "slot"
  | "event"
  | "array"
  | "object"
  | "json"

export interface GeneratedPropSchema {
  name: string
  label: string
  kind: GeneratedPropKind
  rawType: string
  required?: boolean
  options?: Array<string | number>
  defaultValue?: unknown
  description?: string
  isHtml?: boolean
  itemKind?: GeneratedPropKind
  itemOptions?: Array<string | number>
  fields?: GeneratedPropSchema[]
}

export interface GeneratedComponentEntry {
  key: string
  name: string
  label: string
  sourceApp: string
  packageName: string
  exportSubpath: string
  category: string
  description: string
  icon: string
  isProvider: boolean
  acceptsChildren: boolean
  textContent: boolean
  compoundParent?: string
  props: GeneratedPropSchema[]
}

export const GENERATED_REGISTRY_STATS: Record<string, number> = ${JSON.stringify(statsObj, null, 2)}

export const GENERATED_COMPONENT_MANIFEST: readonly GeneratedComponentEntry[] = ${JSON.stringify(entries, null, 2)}
`

  mkdirSync(dirname(OUTPUT_FILE), { recursive: true })
  writeFileSync(OUTPUT_FILE, output, "utf8")

  console.log(`[reliquary:codegen] Emitted ${entries.length} components to ${relative(ROOT_DIR, OUTPUT_FILE)}`)
  for (const [app, count] of Object.entries(statsObj)) {
    console.log(`  - ${app}: ${count}`)
  }
}

main()
