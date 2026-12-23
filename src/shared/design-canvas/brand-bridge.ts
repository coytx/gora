/**
 * The bridge from the project's brand (`brand.json`: OKLch palette, fonts, spacing scale, radii, colour tokens) to the variables of the
 * canvas, so a screen drawn with `$accent`, `pad=m` and `r=l` speaks the brand without the agent copying numbers. The colours become the
 * variables of the collection `Brand` (modes Light and Dark; it is looked up before the built-in `Gora` one), the spacing steps and radii
 * become FLOAT variables `space.<word>` and `radius.<word>` that `pad=` and `r=` read, the fonts STRING variables `font.<role>`.
 * Pure TypeScript.
 */
import type { VariableCollection, VariableDef, VariablesFile } from "./model"
import { DEFAULT_TOKENS } from "./tokens"
import { RADIUS_NAMES, SPACE_NAMES } from "./scales"

export const BRAND_COLLECTION_ID = "gora:brand"

/** The part of a brand the bridge reads (structural, so it needs no import of the design schema). */
export interface BridgeBrand {
  palette?: Record<string, string>
  paletteDark?: Record<string, string>
  fonts?: { display?: string; body?: string; mono?: string }
  spacing?: { unit?: number; scale?: number[] }
  radii?: Array<{ id: string; px: number }>
  tokens?: Array<{ key: string; type: string; role?: string; value?: string; themes?: { light?: string; dark?: string } }>
}

// ---- colour ----
const clamp01 = (x: number): number => Math.min(1, Math.max(0, x))
const gamma = (c: number): number => (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)
const hex2 = (c: number): string => Math.round(clamp01(c) * 255).toString(16).padStart(2, "0")

/** `oklch(L C H)` (L as 0-1 or a percent, H in degrees, an optional `/ alpha`) to `#rrggbb` (`#rrggbbaa`), or null when it does not parse. */
export function oklchToHex(value: string): string | null {
  const m = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*(?:\/\s*([\d.]+%?))?\s*\)$/i.exec(value.trim())
  if (!m) return null
  const L = m[1]!.endsWith("%") ? parseFloat(m[1]!) / 100 : parseFloat(m[1]!)
  const C = parseFloat(m[2]!), h = (parseFloat(m[3]!) * Math.PI) / 180
  if (![L, C, h].every(Number.isFinite)) return null
  const a = C * Math.cos(h), b = C * Math.sin(h)
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b, m_ = L - 0.1055613458 * a - 0.0638541728 * b, s_ = L - 0.0894841775 * a - 1.291485548 * b
  const l = l_ ** 3, mm = m_ ** 3, s = s_ ** 3
  const r = 4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s
  const g = -1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s
  const bl = -0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s
  const alpha = m[4] === undefined ? 1 : m[4].endsWith("%") ? parseFloat(m[4]) / 100 : parseFloat(m[4])
  return `#${hex2(gamma(r))}${hex2(gamma(g))}${hex2(gamma(bl))}${alpha >= 1 ? "" : hex2(alpha)}`
}

const HEX = /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i
const rgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)]
const toHex = (c: [number, number, number]): string => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`
/** `t` of the way from `a` to `b`. */
export const mixHex = (a: string, b: string, t: number): string => { const x = rgb(a), y = rgb(b); return toHex([x[0] + (y[0] - x[0]) * t, x[1] + (y[1] - x[1]) * t, x[2] + (y[2] - x[2]) * t]) }
const lum = (hex: string): number => { const c = rgb(hex).map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4 }); return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]! }
const contrast = (a: string, b: string): number => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }
/** The text colour on an accent: white unless black reads better. */
export const onColor = (hex: string): string => (contrast("#ffffff", hex) >= contrast("#111111", hex) ? "#ffffff" : "#111111")

const colorOf = (v: string | undefined): string | null => { if (!v) return null; const t = v.trim(); return HEX.test(t) ? t.toLowerCase() : oklchToHex(t) }

const PALETTE_NAMES = ["bg", "surface", "fg", "muted", "border", "accent"] as const
/** Brand colour roles to canvas token names. */
const ROLE_TOKEN: Record<string, string> = { background: "bg", surface: "surface", text: "fg", "text-muted": "muted", accent: "accent", "accent-text": "accentFg", border: "border", success: "success", warning: "warning", danger: "danger" }

/** The name a brand colour has on the canvas: `token:color.cover-fg` is `coverFg`. */
export const tokenNameOf = (key: string): string => key.replace(/^token:/, "").replace(/^colou?r\./, "").replace(/[^A-Za-z0-9]+([A-Za-z0-9])/g, (_, c: string) => c.toUpperCase()).replace(/[^A-Za-z0-9]/g, "").slice(0, 40)

/** `#rrggbb` as the `oklch(L C H)` a palette is written in. */
export function hexToOklch(hex: string): string {
  const [r, g, b] = rgb(hex).map((v) => { const x = v / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4 }) as [number, number, number]
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  const C = Math.hypot(A, B), h = C < 0.0005 ? 0 : ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360
  const n = (v: number, d: number): number => Number(v.toFixed(d))
  return `oklch(${n(Math.min(1, L), 4)} ${n(C, 4)} ${n(h, 2)})`
}

export interface BrandTokens { light: Record<string, string>; dark: Record<string, string> }

/** Which colour token stands for a role of the canvas (the first of them), unless its own name is another colour of the canvas (`surface2` with the role surface). */
export function roleHolders(brand: BridgeBrand): Map<string, NonNullable<BridgeBrand["tokens"]>[number]> {
  const out = new Map<string, NonNullable<BridgeBrand["tokens"]>[number]>()
  for (const t of brand.tokens ?? []) {
    const role = t.type === "color" && t.role ? ROLE_TOKEN[t.role] : undefined
    const name = tokenNameOf(t.key)
    if (!role || out.has(role) || (name !== role && name in DEFAULT_TOKENS.light)) continue
    if (colorOf(t.themes?.light ?? t.value) && colorOf(t.themes?.dark ?? t.themes?.light ?? t.value)) out.set(role, t)
  }
  return out
}

/** The colour tokens of a brand for both themes: the palette, the colour tokens with a role over it, and the tokens that follow from them. */
export function brandColorTokens(brand: BridgeBrand): BrandTokens {
  const out: BrandTokens = { light: {}, dark: {} }
  for (const theme of ["light", "dark"] as const) {
    const pal = theme === "dark" ? brand.paletteDark ?? {} : brand.palette ?? {}
    for (const n of PALETTE_NAMES) { const c = colorOf(pal[n]); if (c) out[theme][n] = c }
  }
  const colors = (brand.tokens ?? []).filter((t) => t.type === "color").flatMap((t) => {
    const light = colorOf(t.themes?.light ?? t.value), dark = colorOf(t.themes?.dark ?? t.themes?.light ?? t.value)
    return light && dark ? [{ name: tokenNameOf(t.key), light, dark }] : []
  })
  // a colour with a role stands for that role
  for (const [role, t] of roleHolders(brand)) {
    out.light[role] = colorOf(t.themes?.light ?? t.value)!
    out.dark[role] = colorOf(t.themes?.dark ?? t.themes?.light ?? t.value)!
  }
  // and every colour of the brand is on the canvas under its own name: `token:color.cover-fg` is `$coverFg`
  for (const c of colors) if (c.name) { out.light[c.name] = c.light; out.dark[c.name] = c.dark }
  for (const theme of ["light", "dark"] as const) {
    const t = out[theme]
    const base = DEFAULT_TOKENS[theme]
    const bg = t.bg ?? base.bg!, surface = t.surface ?? base.surface!, border = t.border ?? base.border!, accent = t.accent ?? base.accent!
    if (t.accent && !t.accentFg) t.accentFg = onColor(accent)
    if (t.surface || t.border) t.surface2 ??= mixHex(surface, border, 0.55)
    // the picked part of a switcher stands above its track: the lightest surface in light, a step lighter than the track in dark
    if (t.surface || t.border) t.raised ??= theme === "dark" ? mixHex(t.surface2 ?? surface, t.fg ?? base.fg!, 0.14) : lum(bg) >= lum(surface) ? bg : surface
    if (t.accent) t.accentSoft ??= mixHex(bg, accent, theme === "dark" ? 0.22 : 0.12)
  }
  return out
}

// ---- scales ----
const SPACE_WORDS = ["xs", "s", "m", "l", "xl", "2xl", "3xl"]
const RADIUS_WORDS = ["s", "m", "l", "xl", "2xl"]

/** FLOAT variables of the brand's spacing steps (ascending onto xs s m l xl ...) and radii (by id, and ascending onto s m l xl 2xl). */
export function brandScaleVariables(brand: BridgeBrand): VariableDef[] {
  const out: VariableDef[] = []
  const flo = (name: string, v: number): void => { out.push({ id: `gora:brand:${name}`, name, type: "FLOAT", values: { light: v, dark: v } }) }
  const steps = [...new Set((brand.spacing?.scale ?? []).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b)
  steps.slice(0, SPACE_WORDS.length).forEach((v, i) => flo(`space.${SPACE_WORDS[i]}`, v))
  const radii = [...(brand.radii ?? [])].filter((r) => Number.isFinite(r.px) && r.px >= 0).sort((a, b) => a.px - b.px)
  for (const r of radii) flo(`radius.${r.id}`, r.px)
  const used = new Set(radii.map((r) => r.id))
  radii.slice(0, RADIUS_WORDS.length).forEach((r, i) => { const w = RADIUS_WORDS[i]!; if (!used.has(w)) flo(`radius.${w}`, r.px) })
  return out
}

export interface CanvasScales { space: Record<string, number>; radius: Record<string, number> }

/** The size words the variables of a document add to the built-in ones (`space.m`, `radius.card`). */
export function scalesOf(vars: VariablesFile | undefined): CanvasScales {
  const out: CanvasScales = { space: {}, radius: {} }
  for (const c of vars?.collections ?? []) for (const v of c.variables) {
    if (v.type !== "FLOAT") continue
    const val = v.values[c.defaultModeId] ?? Object.values(v.values)[0]
    if (typeof val !== "number" || !Number.isFinite(val)) continue
    const m = /^(space|radius)\.([A-Za-z0-9]{1,24})$/.exec(v.name)
    if (m) out[m[1] as "space" | "radius"][m[2]!.toLowerCase()] = val
  }
  return out
}

/** The collection `Brand` for a brand, or null when the brand gives nothing the canvas can use. */
export function brandCollection(brand: BridgeBrand): VariableCollection | null {
  const tokens = brandColorTokens(brand)
  const variables: VariableDef[] = []
  const names = new Set([...Object.keys(tokens.light), ...Object.keys(tokens.dark)])
  for (const name of names) {
    const light = tokens.light[name] ?? DEFAULT_TOKENS.light[name], dark = tokens.dark[name] ?? DEFAULT_TOKENS.dark[name]
    if (light && dark) variables.push({ id: `gora:brand:${name}`, name, type: "COLOR", values: { light, dark } })
  }
  variables.push(...brandScaleVariables(brand))
  for (const role of ["display", "body", "mono"] as const) { const f = brand.fonts?.[role]; if (f) variables.push({ id: `gora:brand:font.${role}`, name: `font.${role}`, type: "STRING", values: { light: f, dark: f } }) }
  if (!variables.length) return null
  return { id: BRAND_COLLECTION_ID, name: "Brand", defaultModeId: "light", modes: [{ modeId: "light", name: "Light" }, { modeId: "dark", name: "Dark" }], variables }
}

/** The document's variables with the collection `Brand` of this brand first (a name in it wins over the built-in `Gora` ones); a brand with nothing to give removes it. */
export function applyBrandToVariables(vars: VariablesFile, brand: BridgeBrand): VariablesFile {
  const rest = vars.collections.filter((c) => c.id !== BRAND_COLLECTION_ID)
  const c = brandCollection(brand)
  return { collections: c ? [c, ...rest] : rest }
}

export const BRAND_SCALE_WORDS: { space: readonly string[]; radius: readonly string[] } = { space: SPACE_NAMES, radius: RADIUS_NAMES }
