/** screenshot tool: target rules, the network guard and the result shape (the browser itself is faked). */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest"
import { AssetStore, createMemoryAssetRepository } from "../../assets/service"
import { createScreenshotName } from "../screenshot-name"
import { isAllowedHost, isPublicAddress, runScreenshotTool, type CaptureRequest } from "../screenshot-tool"
import { createChatFiles } from "../service"

const PNG = Buffer.from("89504e470d0a1a0a", "hex")
let base: string
let project: string
let capture: Mock<(request: CaptureRequest) => Promise<Buffer>>
let files: ReturnType<typeof createChatFiles>

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gora-shot-")))
  project = join(base, "project"); mkdirSync(project, { recursive: true }); mkdirSync(join(base, "profile"), { recursive: true })
  const store = new AssetStore({ roots: () => ({ assets: join(base, "profile", "assets"), staging: join(base, "staging") }), repo: createMemoryAssetRepository() })
  files = createChatFiles({ store: () => store, chatRoots: () => [project], profileRoot: () => join(base, "profile"), homes: () => [join(base, "home")] })
  capture = vi.fn<(request: CaptureRequest) => Promise<Buffer>>(async () => PNG)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

const resolver = async (host: string) => (host === "public.test" ? ["93.184.216.34"] : host === "rebind.test" ? ["10.0.0.5"] : [])
const run = (args: object) => runScreenshotTool(args, { chatId: "c1" }, { files, capture, resolver })

describe("no browser on the server: the owner's open window takes the picture", () => {
  const noBrowser = vi.fn(async () => { throw new Error("no Chromium") })
  const window = (outcome: Awaited<ReturnType<NonNullable<Parameters<typeof runScreenshotTool>[2]>["desktop"] & ((input: never) => unknown)>>) => vi.fn(async () => outcome)

  it("takes the chat's own version through the window when no source is given", async () => {
    const desktop = window({ ok: true, png: PNG, title: "Home", url: "http://localhost:5173/" } as never)
    const out = await runScreenshotTool({ viewport: { width: 390, height: 844 } }, { chatId: "c1" }, { files, capture: noBrowser as never, resolver, desktop: desktop as never })
    expect(out).toMatchObject({ ok: true })
    expect(desktop).toHaveBeenCalledWith({ chatId: "c1", url: null, width: 390 })
    expect(noBrowser).not.toHaveBeenCalled()
  })

  it("falls back to the window for a localhost address, not for a public one", async () => {
    const desktop = window({ ok: true, png: PNG, title: "", url: "http://localhost:5173/" } as never)
    const deps = { files, capture: noBrowser as never, resolver, desktop: desktop as never }
    expect(await runScreenshotTool({ url: "http://localhost:5173/" }, { chatId: "c1" }, deps)).toMatchObject({ ok: true })
    expect(desktop).toHaveBeenCalledWith({ chatId: "c1", url: "http://localhost:5173/", width: 1280 })
    expect(await runScreenshotTool({ url: "http://public.test/x" }, { chatId: "c1" }, deps)).toMatchObject({ ok: false })
  })

  it("says in plain words what to do when no window is open", async () => {
    const desktop = window({ ok: false, code: "offline" } as never)
    const out = await runScreenshotTool({}, { chatId: "c1" }, { files, capture: noBrowser as never, resolver, desktop: desktop as never })
    expect(out).toMatchObject({ ok: false })
    expect(String(out.error)).toMatch(/open this project in the Gora desktop app/)
  })
})

describe("address rules", () => {
  it("accepts public addresses only", () => {
    for (const ip of ["93.184.216.34", "8.8.8.8", "2606:4700::1111", "::ffff:5db8:d822", "64:ff9b::808:808", "2002:808:808::1"]) expect(isPublicAddress(ip), ip).toBe(true)
    for (const ip of ["10.1.2.3", "192.168.0.1", "172.16.5.5", "172.31.0.1", "169.254.169.254", "127.0.0.1", "100.64.1.1", "0.0.0.0", "224.0.0.1", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "[::ffff:7f00:1]", "64:ff9b::7f00:1", "64:ff9b::a9fe:a9fe", "2002:7f00:1::1", "2002:a00:1::", "::7f00:1", "::", "0:0:0:0:0:ffff:c0a8:1", "100::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]) {
      expect(isPublicAddress(ip), ip).toBe(false)
    }
  })

  it("allows localhost and public hosts, refuses private ones, hostnames that resolve to private addresses and unknown hosts", async () => {
    expect(await isAllowedHost("localhost", resolver)).toBe(true)
    expect(await isAllowedHost("app.localhost", resolver)).toBe(true)
    expect(await isAllowedHost("127.0.0.1", resolver)).toBe(true)
    expect(await isAllowedHost("[::1]", resolver)).toBe(true)
    expect(await isAllowedHost("public.test", resolver)).toBe(true)
    expect(await isAllowedHost("93.184.216.34", resolver)).toBe(true)
    expect(await isAllowedHost("192.168.1.10", resolver)).toBe(false)
    expect(await isAllowedHost("169.254.169.254", resolver)).toBe(false)
    expect(await isAllowedHost("rebind.test", resolver)).toBe(false)
    expect(await isAllowedHost("nxdomain.test", resolver)).toBe(false)
  })
})

describe("runScreenshotTool", () => {
  it("captures a localhost URL into the scratch folder and returns send_file's image markdown", async () => {
    const out = await run({ url: "http://localhost:5173/", viewport: { width: 390, height: 844 }, fullPage: true, name: "home page" })
    expect(out).toMatchObject({ ok: true })
    expect(String(out.markdown)).toMatch(/^!\[home page\.png\]\(gora-asset:\/\/[a-z0-9]+\)$/)
    expect(String(out.path)).toBe(join(base, "profile", "tmp", "chat-c1", "home page.png"))
    expect(capture).toHaveBeenCalledWith(expect.objectContaining({ width: 390, height: 844, fullPage: true, target: { kind: "url", url: "http://localhost:5173/" } }))
  })

  it("requires exactly one of url, html, path", async () => {
    expect(await run({})).toMatchObject({ ok: false })
    expect(await run({ url: "http://localhost/", html: "<p/>" })).toMatchObject({ ok: false })
    expect(capture).not.toHaveBeenCalled()
  })

  it("refuses private network URLs, other schemes and bad URLs before launching a browser", async () => {
    expect(await run({ url: "http://192.168.1.1/" })).toMatchObject({ ok: false })
    expect(await run({ url: "http://rebind.test/" })).toMatchObject({ ok: false })
    expect(await run({ url: "file:///etc/passwd" })).toMatchObject({ ok: false })
    expect(await run({ url: "not a url" })).toMatchObject({ ok: false })
    expect(await run({ url: "http://public.test/x" })).toMatchObject({ ok: true })
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it("renders html and an html file inside the chat's folders, refusing files outside", async () => {
    expect(await run({ html: "<h1>hi</h1>" })).toMatchObject({ ok: true })
    writeFileSync(join(project, "page.html"), "<p>x</p>")
    expect(await run({ path: join(project, "page.html") })).toMatchObject({ ok: true })
    const request = capture.mock.calls.at(-1)![0] as CaptureRequest
    expect(request.target).toEqual({ kind: "file", path: join(project, "page.html") })
    expect(request.allowFile(join(project, "page.html"))).toBe(true)
    expect(request.allowFile("/etc/passwd")).toBe(false)
    writeFileSync(join(base, "outside.html"), "x")
    expect(await run({ path: join(base, "outside.html") })).toMatchObject({ ok: false })
  })

  it("reports a browser failure as a tool error", async () => {
    capture.mockRejectedValueOnce(new Error("the browser did not start"))
    expect(await run({ html: "x" })).toMatchObject({ ok: false, error: "Screenshot failed: the browser did not start" })
  })

  it("names screenshots safely", () => {
    expect(createScreenshotName("../a/b.png")).toBe("a_b")
    expect(createScreenshotName(undefined, new Date("2026-11-17T12:30:05Z"))).toBe("screenshot-20261117-123005")
  })
})

describe("deadlines: the tool never hangs", () => {
  const never = () => new Promise<string[]>(() => undefined)

  it("refuses a host whose name lookup does not answer in time", async () => {
    const started = Date.now()
    expect(await isAllowedHost("stuck.test", never, 20)).toBe(false)
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it("answers a stuck name lookup of the url with the not-reachable error, without taking a picture", async () => {
    const out = await runScreenshotTool({ url: "http://stuck.test/" }, { chatId: "c1" }, { files, capture, resolver: never, hostTimeoutMs: 20 })
    expect(out).toMatchObject({ ok: false })
    expect(String(out.error)).toMatch(/not reachable/)
    expect(capture).not.toHaveBeenCalled()
  })

  it("ends the whole call at its deadline and tells the browser to stop", async () => {
    let signal: AbortSignal | undefined
    capture.mockImplementation((request) => { signal = request.signal; return new Promise<Buffer>(() => undefined) })
    const started = Date.now()
    const out = await runScreenshotTool({ html: "<p>x</p>" }, { chatId: "c1" }, { files, capture, resolver, callTimeoutMs: 40 })
    expect(Date.now() - started).toBeLessThan(1000)
    expect(out).toMatchObject({ ok: false })
    expect(String(out.error)).toMatch(/timed out/)
    expect(signal?.aborted).toBe(true)
  })

  it("does not abort a call that finishes in time", async () => {
    let signal: AbortSignal | undefined
    capture.mockImplementation(async (request) => { signal = request.signal; return PNG })
    const out = await runScreenshotTool({ html: "<p>x</p>" }, { chatId: "c1" }, { files, capture, resolver, callTimeoutMs: 5000 })
    expect(out).toMatchObject({ ok: true })
    expect(signal?.aborted).toBe(false)
  })
})
