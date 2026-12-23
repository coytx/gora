import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { DesignScreen } from "../../../../../shared/design"
import { saveAcceptance, type AcceptanceReport } from "../acceptance"
import { codegenAcceptanceFindings } from "../facts"
import { generate } from "../generate"
import { writeGenerated } from "../write"
import { screenBrief } from "../../pipeline/briefs"
import { screenKeyOf } from "../../pipeline/plan"
import { bindingDoc } from "./doc"

const frame = (pass: boolean) => ({ screen: "screen:web/orders.list", board: "m1", dev: "m390", width: 390, height: 500, pixelRatio: pass ? 0 : 0.04, boxMax: 0, boxesCompared: 3, boxesOver: pass ? [] : [{ id: "m1l", px: 9, frame: [0, 0, 1, 1], build: [0, 9, 1, 1] }], boxesMissing: 0, pass, thresholds: { pixelRatio: 0.015, boxPx: 4 } })
async function project(pass: boolean, hash?: string): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "cg-gate-"))
  const r = generate(bindingDoc())
  await writeGenerated(root, r)
  const report: AcceptanceReport = { generator: r.manifest.generator, at: "now", pass, screens: [{ key: "screen:web/orders.list", hash: hash ?? r.screens[0]!.hash, pass, frames: [frame(pass) as never] }] }
  await saveAcceptance(root, report)
  return root
}

describe("closing gate: acceptance of generated code", () => {
  it("blocks a screen whose acceptance is red", async () => {
    const found = await codegenAcceptanceFindings(await project(false), ["screen:web/orders.list"])
    expect(found).toHaveLength(1)
    expect(found[0]).toMatchObject({ rule: "codegen.acceptance", severity: "block", where: "screen:web/orders.list" })
    expect(found[0]!.message).toContain("4.00% pixels differ")
  })
  it("lets a green screen, a stale report and an unclaimed screen through", async () => {
    expect(await codegenAcceptanceFindings(await project(true), ["screen:web/orders.list"])).toEqual([])
    expect(await codegenAcceptanceFindings(await project(false, "old"), ["screen:web/orders.list"])).toEqual([])
    expect(await codegenAcceptanceFindings(await project(false), ["screen:web/other"])).toEqual([])
    expect(await codegenAcceptanceFindings(mkdtempSync(join(tmpdir(), "cg-none-")), ["screen:web/orders.list"])).toEqual([])
  })
})

describe("brand fonts in the generated app", () => {
  it("ships the loaded font the frames are drawn in", () => {
    const doc = bindingDoc()
    const text = doc.boards.flatMap((b) => b.nodes).find((n) => n.type === "TEXT")!
    text.style = { ...text.style, fontFamily: "Inter" }
    const r = generate(doc, { fonts: { families: ["Inter"], css: "@font-face{font-family:'Inter';font-weight:400;src:url(data:font/woff2;base64,AAAA) format('woff2');}" } })
    const tokens = String(r.files.find((f) => f.path === "src/styles/tokens.css")!.content)
    expect(tokens).toContain('url("/fonts/')
    expect(r.files.some((f) => f.path.startsWith("public/fonts/"))).toBe(true)
    expect(r.manifest.fonts).toContain("Inter")
  })
})

describe("plan_build briefs", () => {
  const screen = { key: "screen:web/orders.list", route: "/orders", purpose: "", regions: [], states: [], data: [], actions: [] } as unknown as DesignScreen
  it("puts the generated view into the brief and the hash into the key", () => {
    const codegen = { text: "Generated view: src/screens/web/orders-list/Screen.view.tsx", viewPath: "src/screens/web/orders-list/Screen.view.tsx", containerPath: "src/screens/web/orders-list/Screen.tsx" }
    const b = screenBrief({ screen, codegen, section: "orders", notes: [], hasBase: false, stacks: [], waitsFor: [] })
    expect(b.context).toContain("design-codegen")
    expect(b.constraints.join(" ")).toContain("never edited by hand")
    expect(b.successCriteria.join(" ")).toContain("1.5%")
    expect(screenBrief({ screen, section: "orders", notes: [], hasBase: false, stacks: [], waitsFor: [] }).context).not.toContain("design-codegen")
    expect(screenKeyOf(screen, "aaa")).not.toBe(screenKeyOf(screen, "bbb"))
    expect(screenKeyOf(screen)).toBe(screenKeyOf(screen, undefined))
  })
})
