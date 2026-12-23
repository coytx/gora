/** Styles of the canvas: named colours for light and dark. A value `$name` is looked up here; a raw value passes as it is. */
export type CanvasTheme = "light" | "dark"
export interface CanvasTokens {
  light: Record<string, string>
  dark: Record<string, string>
}

export const DEFAULT_TOKENS: CanvasTokens = {
  light: { bg: "#ffffff", fg: "#16181d", muted: "#6b7280", surface: "#f3f4f6", border: "#d9dce3", accent: "#0034ff", accentFg: "#ffffff", danger: "#d92d20", raised: "#ffffff", surface2: "#e8eaee", success: "#12805c", warning: "#b45309", accentSoft: "#e6ecff", overlay: "#0f111799" },
  dark: { bg: "#141518", fg: "#f2f3f5", muted: "#9aa0aa", surface: "#1f2126", border: "#33363d", accent: "#5c7cff", accentFg: "#ffffff", danger: "#ff6b60", raised: "#3d414b", surface2: "#2a2d34", success: "#3ecf9a", warning: "#f5a742", accentSoft: "#222c52", overlay: "#000000a6" },
}
export const DEFAULT_TOKEN_KEYS: readonly string[] = Object.keys(DEFAULT_TOKENS.light)

const SAFE_VALUE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|rgba|hsl|hsla)\([0-9a-zA-Z.,%\s\/-]{1,60}\)|[a-zA-Z]{3,24})$/

/** `_tokens.json`: `{ "light": {name: colour}, "dark": {...} }`, merged over the defaults; a bad entry is dropped. */
export function parseTokens(text: string | null): CanvasTokens {
  const out: CanvasTokens = { light: { ...DEFAULT_TOKENS.light }, dark: { ...DEFAULT_TOKENS.dark } }
  if (!text) return out
  let raw: unknown
  try { raw = JSON.parse(text) } catch { return out }
  if (typeof raw !== "object" || raw === null) return out
  for (const theme of ["light", "dark"] as const) {
    const part = (raw as Record<string, unknown>)[theme]
    if (typeof part !== "object" || part === null) continue
    for (const [k, v] of Object.entries(part)) {
      if (/^[A-Za-z][A-Za-z0-9]{0,23}$/.test(k) && typeof v === "string" && SAFE_VALUE.test(v)) out[theme][k] = v
    }
  }
  return out
}

/** A colour value to CSS. An unknown token falls back to the text colour; anything unsafe becomes the text colour as well. */
export function resolveColor(value: string | undefined, theme: CanvasTheme, tokens: CanvasTokens = DEFAULT_TOKENS): string {
  const table = tokens[theme]
  const fallback = table.fg ?? DEFAULT_TOKENS[theme].fg!
  if (value === undefined || value === "") return fallback
  if (value.startsWith("$")) return table[value.slice(1)] ?? fallback
  return SAFE_VALUE.test(value) ? value : fallback
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!
    row[0] = i
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return row[b.length]!
}

/** The known token a typo most likely means (`mutd` → `muted`), or null. */
export function suggestToken(name: string, keys: readonly string[]): string | null {
  let best: { key: string; d: number } | null = null
  for (const key of keys) {
    const d = distance(name.toLowerCase(), key.toLowerCase())
    if (d <= 2 && (!best || d < best.d)) best = { key, d }
  }
  return best?.key ?? null
}
