/** The seams that let the design tasks run in parallel: each sub-router is its own file and design.ts merges all of them. */
import { describe, expect, it, vi } from "vitest"

vi.mock("../../../db", () => ({ getSqlite: () => ({}), getDatabase: () => ({}), projects: {} }))
vi.mock("drizzle-orm", async (orig) => ({ ...(await orig<typeof import("drizzle-orm")>()), eq: () => ({}) }))
vi.mock("../../../device-file-scope", () => ({ assertDevicePath: () => undefined }))
import { designRouter } from "../design"
import { designCanvasRouter } from "../design-canvas"
import { designCanvasLinksRouter } from "../design-canvas-links"
import { designDirectionRouter } from "../design-direction"
import { designLinksRouter } from "../design-links"
import { designPipelineRouter } from "../design-pipeline"
import { designScanRouter } from "../design-scan"
import { designProviderRouter } from "../design-provider"

const names = (r: { _def: { procedures: object } }) => Object.keys(r._def.procedures)

describe("design sub-routers", () => {
  it("are merged into the design router: every procedure of every sub-router is reachable as design.<name>", () => {
    const merged = new Set(names(designRouter))
    for (const sub of [designScanRouter, designDirectionRouter, designLinksRouter, designPipelineRouter, designCanvasRouter, designCanvasLinksRouter, designProviderRouter]) for (const n of names(sub)) expect(merged.has(n)).toBe(true)
    expect([...merged].filter((n) => !names(designProviderRouter).includes(n)).sort()).toEqual([
      "acceptScreen", "approve", "brand", "brandColor", "brandColorRemove", "buildMissing", "canvasBoardSave", "canvasBoards", "canvasDoc", "canvasFontCss", "canvasImportJson", "canvasLinkChecks", "canvasLinksSync", "canvasMedia", "canvasPlace", "canvasRev", "canvasShot", "canvasView", "get", "impact", "links", "noteScreen", "rescan", "scan", "screen", "screenNotes", "screenShots", "screens", "unacceptScreen", "unapprove",
    ])
  })

  it("keeps scan, the brand view's reads, links and the layout pipeline in their own files", () => {
    expect(names(designScanRouter)).toEqual(["scan", "rescan"])
    expect(names(designDirectionRouter).sort()).toEqual(["brand", "brandColor", "brandColorRemove", "screen", "screens"])
    expect(names(designLinksRouter)).toEqual(["links"])
    expect(names(designCanvasRouter).sort()).toEqual(["canvasBoardSave", "canvasBoards", "canvasDoc", "canvasFontCss", "canvasImportJson", "canvasMedia", "canvasPlace", "canvasRev", "canvasShot", "canvasView"])
    expect(names(designCanvasLinksRouter).sort()).toEqual(["canvasLinkChecks", "canvasLinksSync"])
    expect(names(designPipelineRouter).sort()).toEqual(["acceptScreen", "buildMissing", "impact", "noteScreen", "screenNotes", "screenShots", "unacceptScreen"])
  })
})
