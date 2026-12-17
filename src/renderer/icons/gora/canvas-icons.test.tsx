import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { CANVAS_ICONS, CANVAS_ICON_HAND_DRAWN, CANVAS_ICON_NAMES, CANVAS_ICON_SOURCES } from "../../../shared/design-canvas/canvas-icons"
import * as Icons from "./index"

const inner = (icon: unknown): string => renderToStaticMarkup(createElement(icon as never, { size: 24 })).replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "")

describe("canvas icons follow the Gora icons", () => {
  it("every canvas name draws the glyph of the icon it stands for (regenerate with scripts/gen-canvas-icons.tsx)", () => {
    const drift = Object.entries(CANVAS_ICON_SOURCES).filter(([name, gora]) => CANVAS_ICONS[name] !== inner((Icons as Record<string, unknown>)[gora]))
    expect(drift.map(([n]) => n)).toEqual([])
  })
  it("every name is either a Gora icon or on the hand-drawn list; about a hundred and fifty names", () => {
    const loose = CANVAS_ICON_NAMES.filter((n) => !(n in CANVAS_ICON_SOURCES) && !CANVAS_ICON_HAND_DRAWN.includes(n))
    expect(loose).toEqual([])
    expect(CANVAS_ICON_NAMES.length).toBeGreaterThanOrEqual(120)
  })
  it("the kit's icons exist", () => {
    for (const n of ["home", "search", "plus", "bell", "send", "paperclip", "mic", "settings", "folder", "chevron-right", "loader", "check", "x", "alert", "wifi-off", "message", "bot", "logo", "arrow-up", "inbox"]) expect(CANVAS_ICON_NAMES).toContain(n)
  })
})
