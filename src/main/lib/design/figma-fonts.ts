/**
 * Fonts of an imported file. The families a file uses are read off its text nodes; the server fetches them from Google Fonts
 * (css2 API, woff2, latin and cyrillic subsets) and stores them in the project (`.gora/design/canvas/media/fonts/`, with `fonts.json`).
 * The editor and the server PNG load them from there. A family Google does not have is listed as missing (the text stays in
 * the embedded PT Sans and the report says so). Only fonts.googleapis.com and fonts.gstatic.com are ever contacted.
 */
import { remember, sharedReading } from "./read-cache"
import { createHash } from "node:crypto"
import { lstat, readFile } from "node:fs/promises"
import { join } from "node:path"
import { CANVAS_DIR } from "../../../shared/design-canvas/format"
import type { Board, CanvasDocument } from "../../../shared/design-canvas/model"
import { canvasDir } from "./canvas-store"
import { withDesignLock, writeDesignAtomic } from "./store"

export interface FontUse { family: string; weights: number[]; italic: boolean }
export interface FontFace { file: string; weight: string; style: "normal" | "italic"; range?: string; subset: string }
export interface FontManifest { v: 1; families: Record<string, { faces: FontFace[] }>; missing: string[] }
export interface FontResult { found: string[]; missing: string[]; files: number; bytes: number }
export interface FontFetchEnv {
  fetchImpl?: typeof fetch
  /** Where the css comes from (a test server); default Google. */
  cssBase?: string
  /** Hosts the font files may be downloaded from; default fonts.gstatic.com only. */
  fileHosts?: string[]
}

const EMBEDDED = new Set(["PT Sans"])
const SUBSETS = new Set(["latin", "latin-ext", "cyrillic", "cyrillic-ext"])
const FAMILY_RE = /^[\p{L}\p{N} ._-]{1,60}$/u
const MAX_FILE = 3 * 1024 * 1024
const MAX_FILES = 80
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
export const FONTS_REL = `${CANVAS_DIR}/media/fonts`

/** The families the boards draw text in, with the weights and whether italics are used (a family with no weight is 400). */
export function collectFontUsage(boards: readonly Board[]): FontUse[] {
  const by = new Map<string, { w: Set<number>; italic: boolean }>()
  const add = (st: { fontFamily?: string; fontWeight?: number; italic?: boolean } | undefined): void => {
    const f = st?.fontFamily
    if (!f || EMBEDDED.has(f)) return
    const e = by.get(f) ?? { w: new Set<number>(), italic: false }
    e.w.add(Math.round(st.fontWeight ?? 400))
    if (st.italic) e.italic = true
    by.set(f, e)
  }
  for (const b of boards) for (const n of b.nodes) {
    if (n.type !== "TEXT") continue
    add(n.style)
    for (const s of Object.values(n.styleOverrideTable ?? {})) add({ fontFamily: s.fontFamily ?? n.style?.fontFamily, fontWeight: s.fontWeight ?? n.style?.fontWeight, italic: s.italic ?? n.style?.italic })
  }
  return [...by.entries()].map(([family, e]) => ({ family, weights: [...e.w].filter((w) => w >= 100 && w <= 900).sort((a, b) => a - b), italic: e.italic })).sort((a, b) => (a.family < b.family ? -1 : 1))
}

function candidates(u: FontUse): string[] {
  const fam = encodeURIComponent(u.family).replace(/%20/g, "+")
  const ws = u.weights.length ? u.weights : [400]
  const out: string[] = []
  if (u.italic) out.push(`${fam}:ital,wght@${[...ws.map((w) => `0,${w}`), ...ws.map((w) => `1,${w}`)].join(";")}`)
  out.push(`${fam}:wght@${ws.join(";")}`)
  out.push(`${fam}:wght@400;700`)
  out.push(fam)
  return out
}

interface ParsedFace { subset: string; weight: string; style: "normal" | "italic"; url: string; range?: string }
export function parseGoogleCss(css: string): ParsedFace[] {
  const out: ParsedFace[] = []
  for (const m of css.matchAll(/(?:\/\*\s*([\w-]+)\s*\*\/\s*)?@font-face\s*\{([^}]*)\}/g)) {
    const body = m[2]!
    const prop = (name: string): string | undefined => new RegExp(`${name}\\s*:\\s*([^;]+)`).exec(body)?.[1]?.trim()
    const url = /url\(\s*["']?([^)"']+)["']?\s*\)/.exec(body)?.[1]
    if (!url) continue
    const weight = (prop("font-weight") ?? "400").replace(/[^0-9 ]/g, "").trim() || "400"
    out.push({ subset: m[1] ?? "latin", weight, style: prop("font-style") === "italic" ? "italic" : "normal", url, ...(prop("unicode-range") ? { range: prop("unicode-range") } : {}) })
  }
  return out
}

export async function readFontManifest(root: string): Promise<FontManifest> {
  const empty: FontManifest = { v: 1, families: {}, missing: [] }
  try {
    const dir = await canvasDir(root)
    if (!dir) return empty
    const text = await readFile(join(dir, "media", "fonts", "fonts.json"), "utf8")
    const j = JSON.parse(text) as FontManifest
    return j && j.v === 1 && typeof j.families === "object" ? { v: 1, families: j.families, missing: Array.isArray(j.missing) ? j.missing : [] } : empty
  } catch { return empty }
}

/** Fetches the families from Google Fonts into the project. Never throws for a family that is not found or a failed download: it goes to `missing`. */
export async function downloadGoogleFonts(root: string, uses: readonly FontUse[], env: FontFetchEnv = {}, progress?: (done: number, total: number) => void): Promise<FontResult> {
  const f = env.fetchImpl ?? fetch
  const cssBase = env.cssBase ?? "https://fonts.googleapis.com/css2"
  const hosts = new Set(env.fileHosts ?? ["fonts.gstatic.com"])
  const manifest = await readFontManifest(root)
  const result: FontResult = { found: [], missing: [], files: 0, bytes: 0 }
  const have = new Map<string, string>() // url -> file
  let total = 0
  const covers = (face: FontFace, w: number): boolean => { const p = face.weight.split(" ").map(Number); return p.length >= 2 ? w >= p[0]! && w <= p[1]! : p[0] === w }
  const known = (u: FontUse): boolean => { const faces = manifest.families[u.family]?.faces ?? []; return faces.length > 0 && (u.weights.length ? u.weights : [400]).every((w) => faces.some((x) => covers(x, w))) && (!u.italic || faces.some((x) => x.style === "italic")) }
  progress?.(0, uses.length)
  let done = 0
  for (const u of uses) {
    done++
    progress?.(done, uses.length)
    if (!FAMILY_RE.test(u.family)) { result.missing.push(u.family); continue }
    if (known(u)) { result.found.push(u.family); continue }
    let faces: ParsedFace[] = []
    for (const q of candidates(u)) {
      try {
        const res = await f(`${cssBase}?family=${q}&display=swap`, { redirect: "manual", headers: { "user-agent": UA, accept: "text/css" } })
        if (!res.ok) continue
        faces = parseGoogleCss(await res.text()).filter((x) => SUBSETS.has(x.subset))
        if (faces.length) break
      } catch { /* try the next form */ }
    }
    if (!faces.length) { result.missing.push(u.family); continue }
    const stored: FontFace[] = []
    for (const face of faces) {
      if (total >= MAX_FILES) break
      let host = ""
      try { const url = new URL(face.url); host = url.host; if (!(url.protocol === "https:" || url.hostname === "127.0.0.1")) continue } catch { continue }
      if (!hosts.has(host)) continue
      let file = have.get(face.url)
      if (!file) {
        try {
          const res = await f(face.url, { redirect: "manual" })
          if (!res.ok) continue
          const bytes = new Uint8Array(await res.arrayBuffer())
          if (bytes.length === 0 || bytes.length > MAX_FILE) continue
          file = `${createHash("sha1").update(face.url).digest("hex").slice(0, 12)}.woff2`
          const name = file
          await withDesignLock(root, () => writeDesignAtomic(root, `${FONTS_REL}/${name}`, bytes, MAX_FILE))
          have.set(face.url, file)
          total++; result.files++; result.bytes += bytes.length
        } catch { continue }
      }
      stored.push({ file, weight: face.weight, style: face.style, subset: face.subset, ...(face.range ? { range: face.range } : {}) })
    }
    if (stored.length) {
      const prev = manifest.families[u.family]?.faces ?? []
      const key = (x: FontFace) => `${x.file}|${x.weight}|${x.style}|${x.subset}`
      const merged = new Map(prev.map((x) => [key(x), x] as const))
      for (const x of stored) merged.set(key(x), x)
      manifest.families[u.family] = { faces: [...merged.values()] }
      result.found.push(u.family)
    } else result.missing.push(u.family)
  }
  manifest.missing = [...new Set([...manifest.missing.filter((m) => !result.found.includes(m)), ...result.missing])].sort()
  await withDesignLock(root, () => writeDesignAtomic(root, `${FONTS_REL}/fonts.json`, JSON.stringify(manifest, null, 1), 2_000_000))
  return result
}

/** Google serves a variable font as one file under every weight asked for: such faces become one face with a weight range, so the bytes are on the page once. */
export function mergeFaces(faces: readonly FontFace[]): FontFace[] {
  const by = new Map<string, FontFace>()
  for (const f of faces) {
    const key = `${f.file}|${f.style}|${f.range ?? ""}`
    const old = by.get(key)
    if (!old) { by.set(key, f); continue }
    const ws = `${old.weight} ${f.weight}`.split(" ").map(Number).filter((n) => Number.isFinite(n))
    by.set(key, { ...old, weight: `${Math.min(...ws)} ${Math.max(...ws)}` })
  }
  return [...by.values()]
}

/** The weights a brand's fonts are fetched in: what the size words and the kit use. */
const BRAND_WEIGHTS: Record<string, number[]> = { display: [500, 600, 700, 800], body: [400, 500, 600, 700], mono: [400, 500, 600] }
/** What was already asked for in this process, so a family Google does not have is not asked for on every call. */
const askedFonts = new Set<string>()
const FONT_FETCH_MS = 12_000

/**
 * The fonts a canvas needs and does not have yet: the brand's (`font.display`, `font.body`, `font.mono` of the variables) and every family
 * its texts name. A design with its own typeface is drawn in it, not in a stand-in nobody notices. Never throws; a failed download is tried again after a restart.
 */
export async function ensureCanvasFonts(root: string, doc: Pick<CanvasDocument, "boards" | "variables">, env: FontFetchEnv = {}): Promise<FontResult | null> {
  const want = new Map<string, FontUse>()
  const add = (u: FontUse): void => {
    if (u.family === "Geist" || EMBEDDED.has(u.family)) return
    const old = want.get(u.family)
    want.set(u.family, old ? { family: u.family, weights: [...new Set([...old.weights, ...u.weights])].sort((a, b) => a - b), italic: old.italic || u.italic } : u)
  }
  for (const c of doc.variables.collections) for (const v of c.variables) {
    const role = /^font\.(display|body|mono)$/.exec(v.name)?.[1]
    const family = role ? v.values[c.defaultModeId] ?? Object.values(v.values)[0] : undefined
    if (role && typeof family === "string" && family.trim()) add({ family: family.trim(), weights: BRAND_WEIGHTS[role]!, italic: false })
  }
  for (const u of collectFontUsage(doc.boards)) add(u)
  const todo = [...want.values()].filter((u) => { const key = `${root}|${u.family}|${u.weights.join(",")}|${u.italic}`; if (askedFonts.has(key)) return false; askedFonts.add(key); return true })
  if (!todo.length) return null
  const base = env.fetchImpl ?? fetch
  const timed = ((url: string, init?: RequestInit) => base(url, { ...init, signal: AbortSignal.timeout(FONT_FETCH_MS) })) as typeof fetch
  return downloadGoogleFonts(root, todo, { ...env, fetchImpl: timed }).catch(() => null)
}

const CSS_STR = (s: string): string => s.replace(/[^\p{L}\p{N} ._-]/gu, "")

const fontSheets = new Map<string, { stamp: string; value: { css: string; families: string[] } }>()

/** Changes when the project's fonts do: the manifest is rewritten after every download. */
export async function fontsStamp(root: string): Promise<string> {
  const dir = await canvasDir(root).catch(() => null)
  const st = dir ? await lstat(join(dir, "media", "fonts", "fonts.json")).catch(() => null) : null
  return st ? `${st.mtimeMs}-${st.ctimeMs}-${st.size}` : "none"
}

export const projectFontsShared = sharedReading(async (root: string): Promise<{ css: string; families: string[] }> => {
  const stamp = await fontsStamp(root)
  const hit = fontSheets.get(root)
  if (hit?.stamp === stamp) return remember(fontSheets, root, hit, 2).value
  return remember(fontSheets, root, { stamp, value: await projectFonts(root) }, 2).value
})

/** `@font-face` rules of the project's downloaded fonts (data: URLs, so the server page and the editor need no network) and the families. */
export async function projectFonts(root: string): Promise<{ css: string; families: string[] }> {
  const manifest = await readFontManifest(root)
  const dir = await canvasDir(root).catch(() => null)
  if (!dir) return { css: "", families: [] }
  let css = ""
  const families: string[] = []
  let budget = 14 * 1024 * 1024
  const cache = new Map<string, string>()
  for (const [family, entry] of Object.entries(manifest.families)) {
    let any = false
    for (const face of mergeFaces(entry.faces)) {
      if (!/^[0-9a-f]{12}\.woff2$/.test(face.file) || budget <= 0) continue
      let b64 = cache.get(face.file)
      if (!b64) {
        try {
          const p = join(dir, "media", "fonts", face.file)
          const st = await lstat(p)
          if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_FILE) continue
          b64 = (await readFile(p)).toString("base64")
          cache.set(face.file, b64)
          budget -= b64.length
        } catch { continue }
      }
      const weight = face.weight.replace(/[^0-9 ]/g, "") || "400"
      const range = face.range && /^[U+0-9A-Fa-f,\s-]{1,400}$/.test(face.range) ? `unicode-range:${face.range};` : ""
      css += `@font-face{font-family:'${CSS_STR(family)}';font-style:${face.style === "italic" ? "italic" : "normal"};font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${b64}) format('woff2');${range}}`
      any = true
    }
    if (any) families.push(family)
  }
  return { css, families }
}
