import { describe, expect, it } from "vitest"
import { createCanvasBrowser, type Cdp, type Launched } from "../canvas-browser"

const install = { executable: "/fake", headlessShell: true, libraryPaths: [] }
const size = { width: 10, height: 10, scale: 2 }
const page = (body: string) => `<!doctype html><html><head><style></style></head><body>${body}</body></html>`

/** A browser that answers everything; the picture of a page with "stuck" in it never comes. */
function fake() {
  const log = { launches: 0, tabs: 0, loads: 0, swaps: 0, killed: 0, busy: 0, most: 0 }
  const launch = async (): Promise<Launched> => {
    log.launches++
    const stuck = new Set<string>()
    const cdp: Cdp = {
      send: (async (method: string, params: any, sessionId?: string) => {
        if (method === "Target.createTarget") return { targetId: `t${++log.tabs}` }
        if (method === "Target.attachToTarget") return { sessionId: params.targetId }
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "f" } } }
        if (method === "Page.setDocumentContent") { log.loads++; if (params.html.includes("stuck")) stuck.add(sessionId!); return {} }
        if (method === "Runtime.evaluate" && params.expression.startsWith("document.body.innerHTML")) { log.swaps++; if (params.expression.includes("stuck")) stuck.add(sessionId!) }
        if (method === "Page.captureScreenshot") {
          if (stuck.has(sessionId!)) return new Promise(() => {})
          log.most = Math.max(log.most, ++log.busy)
          await new Promise((r) => setTimeout(r, 5))
          log.busy--
          return { data: "aGk=" }
        }
        return {}
      }) as Cdp["send"],
      on: () => {},
      close: () => {},
    }
    return { cdp, kill: () => { log.killed++ } }
  }
  return { log, launch }
}

describe("the warm browser of the canvas pictures", () => {
  const shoot = (b: ReturnType<typeof createCanvasBrowser>, body: string) => b.picture(install, page(body), size, async (p) => (await p.screenshot()).toString())

  it("one browser and a few tabs for many pictures; a tab with the same head only gets a new body", async () => {
    const { log, launch } = fake()
    const b = createCanvasBrowser({ launch, parallel: 3 })
    expect(await Promise.all(Array.from({ length: 12 }, (_, i) => shoot(b, `p${i}`)))).toEqual(Array(12).fill("hi"))
    expect(log).toMatchObject({ launches: 1, tabs: 3, loads: 3, swaps: 9, most: 3 })
    await b.close()
    expect(log.killed).toBe(1)
  })

  it("a stuck picture fails alone and the others are drawn", async () => {
    const { log, launch } = fake()
    const b = createCanvasBrowser({ launch, parallel: 2, pictureMs: 50 })
    const r = await Promise.allSettled(["a", "stuck", "b", "c"].map((s) => shoot(b, s)))
    expect(r.map((x) => x.status)).toEqual(["fulfilled", "rejected", "fulfilled", "fulfilled"])
    expect((r[1] as PromiseRejectedResult).reason.message).toContain("timed out")
    expect(log.launches).toBe(1)
    await b.close()
  })
})
