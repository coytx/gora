import { GEIST_FONTS } from "./geist-data"
import { PT_SANS_FONTS } from "./fonts-data"

const RANGES = {
  cyrillic: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  ruble: "U+20BD",
  symbols: "U+2190-2193,U+2605,U+2713",
  latin: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2212,U+2215,U+FEFF,U+FFFD",
}
const GEIST_RANGES = {
  latin: "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD",
  cyrillic: "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116",
  "cyrillic-ext": "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F",
}

let cached: string | null = null
let cachedCanvas: string | null = null

/** `@font-face` rules of PT Sans (SIL OFL), base64: embedded in the preview and PDF pages, never fetched. */
export function presentationFontCss(): string {
  cached ??= PT_SANS_FONTS.map((font) => `@font-face{font-family:'PT Sans';font-style:normal;font-weight:${font.weight};font-display:block;src:url(data:font/woff2;base64,${font.base64}) format('woff2');unicode-range:${RANGES[font.subset]}}`).join("")
  return cached
}

/** `@font-face` rules of Geist (SIL OFL, one variable file per subset, weights 100-900) for the canvas, with PT Sans behind it (ruble, arrows). */
export function geistFontCss(): string {
  return GEIST_FONTS.map((font) => `@font-face{font-family:'Geist';font-style:normal;font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,${font.base64}) format('woff2');unicode-range:${GEIST_RANGES[font.subset]}}`).join("")
}

/** The fonts of the canvas: Geist, then PT Sans for what Geist has no glyph for. The editor and the server page both embed exactly this. */
export function canvasFontCss(): string {
  cachedCanvas ??= geistFontCss() + presentationFontCss()
  return cachedCanvas
}
