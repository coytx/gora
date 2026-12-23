/**
 * The vocabulary of sizes of the canvas: words for spacing, radius, shadow and type, so a node line says `pad=m r=l t=sub` and not
 * `pad=12 r=12 font=PT Sans/400/14/20 c=$muted`. The scales are those of the desktop Gora (`globals.css` radii, a 4 px spacing step).
 * Tokens are sugar: the expansion writes plain numbers into the node, so a stored board never depends on this table.
 * Pure TypeScript.
 */

/** Spacing: `pad=m`, `gap=s`, `pad=0,l`. A plain number is still fine. */
export const SPACE: Readonly<Record<string, number>> = { none: 0, xs: 4, s: 8, m: 12, l: 16, xl: 24, "2xl": 32, "3xl": 48 }

/** Corner radius: `r=l`. `full` is a pill or a circle. */
export const RADIUS: Readonly<Record<string, number>> = { none: 0, xs: 4, s: 6, m: 8, l: 12, xl: 18, "2xl": 24, full: 999 }

export interface ShadowSpec { y: number; blur: number; spread?: number; color: string }
/** Shadow: `shadow=soft` (a card at rest), `shadow=float` (a sheet, a button above the content). */
export const SHADOWS: Readonly<Record<string, readonly ShadowSpec[]>> = {
  soft: [{ y: 1, blur: 2, color: "#0000000d" }, { y: 2, blur: 8, color: "#00000012" }],
  float: [{ y: 2, blur: 6, color: "#0000001a" }, { y: 10, blur: 28, color: "#00000029" }],
}

export interface TypeStyleSpec { size: number; weight: number; lineHeight: number; letterSpacing?: number; color?: string }
/** Text style: `t=title`. Sets the size, weight, line height and (for muted styles) the colour; a later `c=` still wins. Family: Geist, which stands for the brand's own fonts once the project has them (render.ts). mega, hero and h1 are for pages that sell or tell, not for tools. */
export const TEXT_STYLES: Readonly<Record<string, TypeStyleSpec>> = {
  mega: { size: 120, weight: 700, lineHeight: 112, letterSpacing: -4 },
  hero: { size: 72, weight: 700, lineHeight: 74, letterSpacing: -2 },
  h1: { size: 48, weight: 700, lineHeight: 52, letterSpacing: -1.2 },
  display: { size: 32, weight: 700, lineHeight: 38, letterSpacing: -0.5 },
  title: { size: 24, weight: 600, lineHeight: 30, letterSpacing: -0.3 },
  h: { size: 17, weight: 600, lineHeight: 24 },
  body: { size: 16, weight: 400, lineHeight: 24 },
  btn: { size: 16, weight: 600, lineHeight: 20 },
  label: { size: 14, weight: 500, lineHeight: 20 },
  sub: { size: 14, weight: 400, lineHeight: 20, color: "$muted" },
  cap: { size: 13, weight: 400, lineHeight: 18, color: "$muted" },
}

export const SPACE_NAMES: readonly string[] = Object.keys(SPACE)
export const RADIUS_NAMES: readonly string[] = Object.keys(RADIUS)
export const SHADOW_NAMES: readonly string[] = Object.keys(SHADOWS)
export const TEXT_STYLE_NAMES: readonly string[] = Object.keys(TEXT_STYLES)
export const BUILTIN_FONT = "Geist"
