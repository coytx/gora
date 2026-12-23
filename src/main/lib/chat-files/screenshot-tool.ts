/**
 * Agent tool `screenshot`: a PNG of a web page, an HTML string or an HTML file,
 * taken with the Chromium that Playwright installed on the server (no browser
 * library: the DevTools protocol over a WebSocket). Targets are the machine's own
 * loopback (a dev server the agent started) or public http(s) hosts; every
 * request the page makes is checked again, so a redirect or a script cannot
 * reach the private network. The PNG lands in the chat's scratch folder and the
 * result is the same markdown as `send_file`.
 */
import { spawn } from "node:child_process"
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { isIP } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { z } from "zod"
import { getRuntime } from "../../runtime"
import { getChatFiles } from "./index"
import { desktopShotProblem, requestAgentSnap, type AgentSnapOutcome } from "../preview-results/agent-snaps"
import { createScreenshotName } from "./screenshot-name"
import type { ChatFiles } from "./service"

export const SCREENSHOT_TOOL_NAME = "screenshot"

export const screenshotToolShape = {
  url: z.string().max(4096).optional().describe("http(s) URL: a dev server on localhost, or a public site. Leave all of url, html and path out to photograph this chat's own version of the project site (needs the owner's Gora window open)."),
  html: z.string().max(2_000_000).optional().describe("HTML to render"),
  path: z.string().max(4096).optional().describe("Absolute path of an HTML file (or image) inside this chat's folders"),
  viewport: z.object({ width: z.number().int().min(200).max(3840), height: z.number().int().min(200).max(4000) }).optional().describe("Default 1280x800"),
  fullPage: z.boolean().optional().describe("Capture the whole scrollable page (up to 16000 px tall)"),
  name: z.string().max(100).optional().describe("File name without extension"),
}
const screenshotInput = z.object(screenshotToolShape)
export type ScreenshotInput = z.infer<typeof screenshotInput>

export const SCREENSHOT_DESCRIPTION =
  "Take a screenshot of a web page and show it to the user. Give one of: url (a dev server on localhost, or a public http(s) site), html (a string), path (an HTML file inside this chat's folders); give none to photograph this chat's own version of the project site, which the owner's open Gora window takes (use viewport width 390 for a phone). Optional viewport {width,height} (default 1280x800) and fullPage. Returns markdown for the PNG: paste it into your reply."

// ── Network guard ───────────────────────────────────────────────────────────

function ipv4Parts(ip: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(ip)
  return m ? m.slice(1).map(Number) : null
}

export function isLoopbackAddress(ip: string): boolean {
  const v4 = ipv4Parts(ip)
  if (v4) return v4[0] === 127
  const g = ipv6Groups(ip)
  if (!g) return false
  if (g.slice(0, 7).every((n) => n === 0)) return g[7] === 1
  if (g.slice(0, 5).every((n) => n === 0) && g[5] === 0xffff) return (g[6]! >> 8) === 127
  return false
}

/** Parse an IPv6 literal into 8 groups (handles "::" and a dotted v4 tail); null when malformed. */
function ipv6Groups(input: string): number[] | null {
  let ip = input.toLowerCase().replace(/^\[|\]$/g, "")
  const zone = ip.indexOf("%")
  if (zone >= 0) ip = ip.slice(0, zone)
  const tail = /(\d+\.\d+\.\d+\.\d+)$/.exec(ip)
  if (tail) {
    const v4 = ipv4Parts(tail[1]!)
    if (!v4 || v4.some((n) => n > 255)) return null
    ip = ip.slice(0, tail.index) + ((v4[0]! << 8) | v4[1]!).toString(16) + ":" + ((v4[2]! << 8) | v4[3]!).toString(16)
  }
  const halves = ip.split("::")
  if (halves.length > 2) return null
  const parse = (part: string) => (part === "" ? [] : part.split(":"))
  const head = parse(halves[0]!)
  const rest = halves.length === 2 ? parse(halves[1]!) : []
  const missing = 8 - head.length - rest.length
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null
  const all = [...head, ...(halves.length === 2 ? Array(missing).fill("0") : []), ...rest]
  const out = all.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN))
  return out.length === 8 && out.every((n) => !Number.isNaN(n)) ? out : null
}

/** A routable address on the public internet (not private, link-local, CGNAT, multicast or reserved). */
export function isPublicAddress(input: string): boolean {
  const ip = input.replace(/^\[|\]$/g, "")
  const v4 = ipv4Parts(ip)
  if (v4) {
    const [a, b] = v4 as [number, number, number, number]
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && (b === 168 || (b === 0 && v4[2] === 0) || (b === 0 && v4[2] === 2))) return false
    if (a === 198 && (b === 18 || b === 19 || (b === 51 && v4[2] === 100))) return false
    if (a === 203 && b === 0 && v4[2] === 113) return false
    return true
  }
  const g = ipv6Groups(ip)
  if (!g) return false
  const embedded = (hi: number, lo: number) => isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`)
  const zeros5 = g.slice(0, 5).every((n) => n === 0)
  if (g.slice(0, 7).every((n) => n === 0)) return false // :: and ::1
  if (zeros5 && g[5] === 0xffff) return embedded(g[6]!, g[7]!) // v4-mapped
  if (zeros5 && g[5] === 0) return embedded(g[6]!, g[7]!) // v4-compatible
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((n) => n === 0)) return embedded(g[6]!, g[7]!) // NAT64
  if (g[0] === 0x2002) return embedded(g[1]!, g[2]!) // 6to4
  if (g[0] === 0x2001 && g[1] === 0) return false // Teredo
  if (g[0] === 0x100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return false // discard
  if ((g[0]! & 0xfe00) === 0xfc00 || (g[0]! & 0xffc0) === 0xfe80 || (g[0]! & 0xff00) === 0xff00) return false
  if (g[0] === 0x2001 && g[1] === 0xdb8) return false
  return true
}

export type HostResolver = (hostname: string) => Promise<string[]>

const defaultResolver: HostResolver = async (hostname) => (await lookup(hostname, { all: true })).map((entry) => entry.address)

function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  return host === "localhost" || host.endsWith(".localhost") || isLoopbackAddress(host)
}

/** A name that does not resolve this fast is refused: a stuck DNS lookup must not hold a tool call (the stall watchdog then sees a hung agent). */
export const HOST_RESOLVE_TIMEOUT_MS = 5_000

/** Race `work` against a deadline; the timer never outlives the race. */
function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<T>((resolve) => { timer = setTimeout(() => resolve(onTimeout()), ms) })
  return Promise.race([work, late]).finally(() => clearTimeout(timer))
}

/** Loopback hosts and hosts that resolve only to public addresses may be fetched. */
export async function isAllowedHost(hostname: string, resolver: HostResolver = defaultResolver, timeoutMs = HOST_RESOLVE_TIMEOUT_MS): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase()
  if (!host) return false
  if (host === "localhost" || host.endsWith(".localhost")) return true
  if (isIP(host)) return isLoopbackAddress(host) || isPublicAddress(host)
  try {
    const addresses = await withDeadline(resolver(host), timeoutMs, () => [] as string[])
    return addresses.length > 0 && addresses.every(isPublicAddress)
  } catch {
    return false
  }
}

// ── Browser ─────────────────────────────────────────────────────────────────

export interface BrowserInstall {
  executable: string
  headlessShell: boolean
  libraryPaths: string[]
}

function highest(dir: string, prefix: string): string[] {
  try {
    return readdirSync(dir).filter((name) => name.startsWith(prefix)).sort((a, b) => (Number(b.split("-").pop()) || 0) - (Number(a.split("-").pop()) || 0)).map((name) => join(dir, name))
  } catch { return [] }
}

/** The Chromium Playwright installed (headless shell preferred), plus the folders holding its shared libraries. */
export function findBrowser(env: NodeJS.ProcessEnv = process.env): BrowserInstall | null {
  // No runtime (a unit test, a bare script): the environment and the home folder still say where the browsers are
  let profile: { home: string; profileRoot: string } | null = null
  try { profile = getRuntime().host.paths } catch { profile = null }
  const roots = [env.PLAYWRIGHT_BROWSERS_PATH, profile && join(profile.home, ".cache", "ms-playwright"), profile && join(profile.profileRoot, "home", ".cache", "ms-playwright"), join(env.HOME ?? "", ".cache", "ms-playwright")]
    .filter((root): root is string => Boolean(root) && existsSync(root!))
  const libs = [env.GORA_CHROMIUM_LIBS, profile && join(profile.profileRoot, "tools", "chromium-libs"), "/tmp/pw-libs/extract/usr/lib/x86_64-linux-gnu"]
    .filter((dir): dir is string => Boolean(dir) && existsSync(dir!))
  if (env.GORA_CHROMIUM && existsSync(env.GORA_CHROMIUM)) return { executable: env.GORA_CHROMIUM, headlessShell: /headless-shell/.test(env.GORA_CHROMIUM), libraryPaths: libs }
  for (const root of roots) {
    for (const dir of highest(root, "chromium_headless_shell-")) {
      for (const sub of readdirSync(dir).filter((name) => name.startsWith("chrome-headless-shell"))) {
        const executable = join(dir, sub, "chrome-headless-shell")
        if (existsSync(executable)) return { executable, headlessShell: true, libraryPaths: libs }
      }
    }
    for (const dir of highest(root, "chromium-")) {
      for (const candidate of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
        if (existsSync(join(dir, candidate))) return { executable: join(dir, candidate), headlessShell: false, libraryPaths: libs }
      }
    }
  }
  return null
}

export interface CaptureRequest {
  target: { kind: "url"; url: string } | { kind: "html"; html: string } | { kind: "file"; path: string }
  width: number
  height: number
  fullPage: boolean
  /** May the page request this file:// path (file targets only)? */
  allowFile: (path: string) => boolean
  isAllowedUrlHost: (hostname: string) => Promise<boolean>
  /** The picture is at least / at most this tall (full-page captures; «Результаты» pictures are 700..2400 px). */
  minHeight?: number
  maxHeight?: number
  /** Give up (and kill the browser) after this long; default 45 s. */
  timeoutMs?: number
  /** Kill the browser at once when this fires (a quit, the owner came back). */
  signal?: AbortSignal
  /** A JavaScript expression evaluated in the page after it has loaded (and the fonts are ready), just before the picture: its JSON-able value comes back as `evaluated`. */
  evaluate?: string
  /** Called with the address of every request the page made that was refused (the canvas test asserts there are none). */
  onBlocked?: (url: string) => void
  /** Run no script of the page (a design from a stranger is only drawn, never run). */
  disableScripts?: boolean
  /** Device pixel ratio of the picture (default 1; the canvas tool takes 2 so a 12 px text is readable). */
  scale?: number
}

const MAX_FULL_PAGE_HEIGHT = 16_000
const TOTAL_TIMEOUT_MS = 45_000

interface Cdp {
  send: <T = any>(method: string, params?: object, sessionId?: string) => Promise<T>
  on: (method: string, handler: (params: any, sessionId?: string) => void) => void
  close: () => void
}

export async function connectCdp(url: string): Promise<Cdp> {
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("could not connect to the browser")); socket.onclose = () => reject(new Error("browser closed")) })
  let id = 0
  let closed = false
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
  const handlers = new Map<string, Array<(params: any, sessionId?: string) => void>>()
  socket.onmessage = (event) => {
    const message = JSON.parse(String(event.data))
    if (message.id !== undefined) {
      const entry = pending.get(message.id)
      if (!entry) return
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(message.error.message ?? "browser error")); else entry.resolve(message.result)
    } else if (message.method) {
      for (const handler of handlers.get(message.method) ?? []) handler(message.params, message.sessionId)
    }
  }
  socket.onclose = () => { closed = true; for (const entry of pending.values()) entry.reject(new Error("browser closed")); pending.clear() }
  return {
    send: (method, params, sessionId) => new Promise((resolve, reject) => {
      // a closed socket drops what is sent without a word: the answer would be awaited for ever
      if (closed || socket.readyState !== WebSocket.OPEN) { reject(new Error("browser closed")); return }
      const messageId = ++id
      pending.set(messageId, { resolve, reject })
      socket.send(JSON.stringify({ id: messageId, method, params: params ?? {}, ...(sessionId ? { sessionId } : {}) }))
    }),
    on: (method, handler) => { handlers.set(method, [...(handlers.get(method) ?? []), handler]) },
    close: () => { try { socket.close() } catch { /* already closed */ } },
  }
}

function launchBrowser(browser: BrowserInstall, profileDir: string, handle: { kill?: () => void } = {}, extraArgs: string[] = []): Promise<{ wsUrl: string; kill: () => void; stderr: () => string }> {
  const args = ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--disable-extensions", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, ...extraArgs]
  if (!browser.headlessShell) args.unshift("--headless=new")
  const libs = browser.libraryPaths.join(":")
  const child = spawn(browser.executable, [...args, "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
    // Its own process group: the zygote, GPU and renderer children go with it (a leftover browser holds pids)
    detached: process.platform !== "win32",
    env: { ...process.env, ...(libs ? { LD_LIBRARY_PATH: [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {}) },
  })
  let log = ""
  return new Promise((resolve, reject) => {
    const kill = () => {
      try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL") } catch { try { child.kill("SIGKILL") } catch { /* gone */ } }
    }
    // A timeout or abort during the start kills it at once, not after the start finishes: no second browser overlaps in the queue
    handle.kill = kill
    const timer = setTimeout(() => { kill(); reject(new Error(`the browser did not start${log ? `: ${log.trim().split("\n").slice(-2).join(" ")}` : ""}`)) }, 15_000)
    child.stderr!.on("data", (chunk) => {
      log = (log + String(chunk)).slice(-4000)
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(log)
      if (match) { clearTimeout(timer); resolve({ wsUrl: match[1]!, kill, stderr: () => log }) }
    })
    child.on("error", (error) => { clearTimeout(timer); reject(new Error(`the browser did not start: ${error.message}`)) })
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the browser exited (${code}) before it was ready: ${log.trim().split("\n").slice(-2).join(" ")}`)) })
  })
}

/** Render the target in a throw-away headless Chromium and return the PNG. */
export async function captureWithBrowser(request: CaptureRequest, browser: BrowserInstall): Promise<Buffer> {
  return (await captureDetailed(request, browser)).png
}

/** The same, with the page's title. The browser is always gone when this settles (timeout and `signal` kill it). */
export async function captureDetailed(request: CaptureRequest, browser: BrowserInstall): Promise<{ png: Buffer; title: string; evaluated?: unknown }> {
  if (request.signal?.aborted) throw new Error("capture cancelled")
  const profileDir = mkdtempSync(join(tmpdir(), "gora-shot-"))
  let launched: Awaited<ReturnType<typeof launchBrowser>> | null = null
  let cdp: Cdp | null = null
  let killed = false
  const startHandle: { kill?: () => void } = {}
  const kill = () => { killed = true; (launched?.kill ?? startHandle.kill)?.() }
  const deadline = setTimeout(kill, request.timeoutMs ?? TOTAL_TIMEOUT_MS)
  const onAbort = () => kill()
  request.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    launched = await launchBrowser(browser, profileDir, startHandle)
    if (killed) throw new Error(request.signal?.aborted ? "capture cancelled" : "capture timed out")
    cdp = await connectCdp(launched.wsUrl)
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const send = <T = any>(method: string, params?: object) => cdp!.send<T>(method, params, sessionId)
    const hostVerdicts = new Map<string, Promise<boolean>>()
    cdp.on("Fetch.requestPaused", (params, session) => {
      if (session !== sessionId) return
      void (async () => {
        let allowed = false
        try {
          const url = new URL(params.request.url)
          if (url.protocol === "data:" || url.protocol === "about:" || url.protocol === "blob:") allowed = true
          else if (url.protocol === "file:") allowed = request.target.kind === "file" && request.allowFile(decodeURIComponent(url.pathname))
          else if (url.protocol === "http:" || url.protocol === "https:") {
            if (!hostVerdicts.has(url.hostname)) hostVerdicts.set(url.hostname, request.isAllowedUrlHost(url.hostname))
            allowed = await hostVerdicts.get(url.hostname)!
          }
        } catch { allowed = false }
        try {
          if (allowed) await send("Fetch.continueRequest", { requestId: params.requestId })
          else { request.onBlocked?.(String(params.request.url)); await send("Fetch.failRequest", { requestId: params.requestId, errorReason: "AccessDenied" }) }
        } catch { /* the page navigated away */ }
      })()
    })
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] })
    await send("Page.enable")
    if (request.disableScripts) await send("Emulation.setScriptExecutionDisabled", { value: true })
    await send("Page.setLifecycleEventsEnabled", { enabled: true })
    await send("Emulation.setDeviceMetricsOverride", { width: request.width, height: request.height, deviceScaleFactor: Math.min(3, Math.max(1, request.scale ?? 1)), mobile: false })
    let idle: () => void = () => {}
    const idled = new Promise<void>((resolve) => { idle = resolve })
    cdp.on("Page.lifecycleEvent", (params, session) => { if (session === sessionId && params.name === "networkIdle") idle() })
    const loaded = new Promise<void>((resolve) => { cdp!.on("Page.loadEventFired", (_params, session) => { if (session === sessionId) resolve() }) })
    const { target } = request
    if (target.kind === "html") {
      await send("Page.navigate", { url: "about:blank" })
      const tree = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")
      await send("Page.setDocumentContent", { frameId: tree.frameTree.frame.id, html: target.html })
    } else {
      const url = target.kind === "url" ? target.url : pathToFileURL(target.path).href
      const navigated = await send<{ errorText?: string }>("Page.navigate", { url })
      if (navigated.errorText) throw new Error(`could not open the page: ${navigated.errorText}`)
    }
    await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 20_000))])
    await Promise.race([idled, new Promise((resolve) => setTimeout(resolve, 4_000))])
    await send("Runtime.evaluate", { expression: "document.fonts ? document.fonts.ready.then(() => 1) : 1", awaitPromise: true }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 250))
    let clip: object | undefined
    if (request.fullPage) {
      const metrics = await send<{ cssContentSize?: { width: number; height: number }; contentSize: { width: number; height: number } }>("Page.getLayoutMetrics")
      const size = metrics.cssContentSize ?? metrics.contentSize
      const height = Math.min(Math.max(Math.ceil(size.height), request.minHeight ?? 0), request.maxHeight ?? MAX_FULL_PAGE_HEIGHT, MAX_FULL_PAGE_HEIGHT)
      clip = { x: 0, y: 0, width: Math.min(Math.ceil(size.width), 16_000), height, scale: 1 }
    }
    let evaluated: unknown
    if (request.evaluate) {
      const r = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression: request.evaluate, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw new Error(`the page script failed: ${r.exceptionDetails.text ?? "error"}`)
      evaluated = r.result?.value
    }
    const shot = await send<{ data: string }>("Page.captureScreenshot", { format: "png", ...(clip ? { clip, captureBeyondViewport: true } : {}) })
    const titled = await send<{ result?: { value?: unknown } }>("Runtime.evaluate", { expression: "document.title", returnByValue: true }).catch(() => null)
    const title = typeof titled?.result?.value === "string" ? titled.result.value.slice(0, 200) : ""
    return { png: Buffer.from(shot.data, "base64"), title, ...(request.evaluate ? { evaluated } : {}) }
  } catch (error) {
    if (killed) throw new Error(request.signal?.aborted ? "capture cancelled" : "capture timed out")
    throw error
  } finally {
    clearTimeout(deadline)
    request.signal?.removeEventListener("abort", onAbort)
    cdp?.close()
    launched?.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
}

/**
 * Print a self-contained HTML document (no network, data: resources only) to PDF with the page's own `@page` size.
 * The browser starts with every host unresolvable and every request except data:/about: refused, and is always gone
 * when this settles.
 */
export async function printToPdf(request: { html: string; timeoutMs?: number; signal?: AbortSignal }, browser: BrowserInstall): Promise<Buffer> {
  if (request.signal?.aborted) throw new Error("print cancelled")
  const profileDir = mkdtempSync(join(tmpdir(), "gora-pdf-"))
  let launched: Awaited<ReturnType<typeof launchBrowser>> | null = null
  let cdp: Cdp | null = null
  let killed = false
  const startHandle: { kill?: () => void } = {}
  const kill = () => { killed = true; (launched?.kill ?? startHandle.kill)?.() }
  const deadline = setTimeout(kill, request.timeoutMs ?? TOTAL_TIMEOUT_MS)
  const onAbort = () => kill()
  request.signal?.addEventListener("abort", onAbort, { once: true })
  try {
    launched = await launchBrowser(browser, profileDir, startHandle, ["--host-resolver-rules=MAP * ~NOTFOUND"])
    if (killed) throw new Error(request.signal?.aborted ? "print cancelled" : "print timed out")
    cdp = await connectCdp(launched.wsUrl)
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" })
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    const send = <T = any>(method: string, params?: object) => cdp!.send<T>(method, params, sessionId)
    cdp.on("Fetch.requestPaused", (params, session) => {
      if (session !== sessionId) return
      const allowed = /^(data|about):/i.test(String(params.request?.url ?? ""))
      void send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId: params.requestId, ...(allowed ? {} : { errorReason: "AccessDenied" }) }).catch(() => undefined)
    })
    await send("Fetch.enable", { patterns: [{ urlPattern: "*" }] })
    await send("Page.enable")
    await send("Page.navigate", { url: "about:blank" })
    const tree = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")
    await send("Page.setDocumentContent", { frameId: tree.frameTree.frame.id, html: request.html })
    await send("Runtime.evaluate", { expression: "document.fonts ? document.fonts.ready.then(() => 1) : 1", awaitPromise: true }).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 300))
    const printed = await send<{ data: string }>("Page.printToPDF", { printBackground: true, preferCSSPageSize: true, transferMode: "ReturnAsBase64" })
    return Buffer.from(printed.data, "base64")
  } catch (error) {
    if (killed) throw new Error(request.signal?.aborted ? "print cancelled" : "print timed out")
    throw error
  } finally {
    clearTimeout(deadline)
    request.signal?.removeEventListener("abort", onAbort)
    cdp?.close()
    launched?.kill()
    rmSync(profileDir, { recursive: true, force: true })
  }
}

export interface ScreenshotDeps {
  files: ChatFiles
  capture: (request: CaptureRequest) => Promise<Buffer>
  resolver?: HostResolver
  /** Deadlines (tests only): the whole call, and one host name lookup. */
  callTimeoutMs?: number
  hostTimeoutMs?: number
  /** The owner's open Gora window takes the picture (the chat's own version, or a localhost address) when this server has no browser. */
  desktop?: (input: { chatId: string; url: string | null; width: number }) => Promise<AgentSnapOutcome>
}


function defaultDeps(): ScreenshotDeps {
  return {
    files: getChatFiles(),
    desktop: (input) => requestAgentSnap({ chatId: input.chatId, url: input.url, width: input.width }),
    capture: async (request) => {
      const browser = findBrowser()
      if (!browser) throw new Error("no Chromium is installed on this server (Playwright browsers folder not found)")
      return captureWithBrowser(request, browser)
    },
  }
}

/** The whole tool call (host checks, the browser, the owner's window, the file import) ends within this, whatever hangs. */
export const SCREENSHOT_CALL_TIMEOUT_MS = 90_000

/** Take the screenshot and return `send_file`'s markdown for it; never throws and never hangs (an outer deadline kills the browser). */
export async function runScreenshotTool(rawArgs: unknown, context: { chatId: string }, deps: ScreenshotDeps = defaultDeps()): Promise<Record<string, unknown>> {
  const limit = deps.callTimeoutMs ?? SCREENSHOT_CALL_TIMEOUT_MS
  const abort = new AbortController()
  const timedOut = { ok: false, error: `Screenshot timed out after ${Math.round(limit / 1000)} s (the page, the network or the browser did not answer). Try again, or check that the page opens.` } as Record<string, unknown>
  const work = runScreenshotToolInner(rawArgs, context, deps, abort.signal).catch((error): Record<string, unknown> => ({ ok: false, error: `Screenshot failed: ${error instanceof Error ? error.message : String(error)}` }))
  return withDeadline(work, limit, () => { abort.abort(); return timedOut })
}

async function runScreenshotToolInner(rawArgs: unknown, context: { chatId: string }, deps: ScreenshotDeps, signal: AbortSignal): Promise<Record<string, unknown>> {
  const parsed = screenshotInput.safeParse(rawArgs ?? {})
  if (!parsed.success) return { ok: false, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ") }
  const args = parsed.data
  const sources = [args.url, args.html, args.path].filter((value) => value !== undefined)
  if (sources.length > 1) return { ok: false, error: "Give only one of url, html or path (none: this chat's own version of the site)." }
  const { files } = deps
  const resolver = deps.resolver
  const isAllowedUrlHost = (hostname: string) => isAllowedHost(hostname, resolver, deps.hostTimeoutMs)
  let target: CaptureRequest["target"]
  let allowFile: CaptureRequest["allowFile"] = () => false
  let png: Buffer | undefined
  const viewport = args.viewport ?? { width: 1280, height: 800 }
  const viaWindow = async (url: string | null): Promise<Buffer | { ok: false; error: string }> => {
    const outcome = await (deps.desktop ?? ((input) => requestAgentSnap(input)))({ chatId: context.chatId, url, width: viewport.width })
    return outcome.ok ? outcome.png : { ok: false, error: desktopShotProblem(outcome) }
  }
  if (sources.length === 0) {
    const shot = await viaWindow(null)
    if (!Buffer.isBuffer(shot)) return shot
    png = shot
    target = { kind: "html", html: "" }
  } else if (args.url !== undefined) {
    let url: URL
    try { url = new URL(args.url) } catch { return { ok: false, error: `Not a valid URL: ${args.url}` } }
    if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, error: "Only http(s) URLs can be captured (use html or path for local content)." }
    if (!(await isAllowedUrlHost(url.hostname))) {
      return { ok: false, error: `${url.hostname} is not reachable for screenshots: only localhost (a dev server on this machine) and public websites are allowed, not private network addresses.` }
    }
    target = { kind: "url", url: url.href }
  } else if (args.html !== undefined) {
    target = { kind: "html", html: args.html }
  } else {
    const located = files.locate(context.chatId, args.path!)
    if (!located.ok) return { ok: false, error: `${args.path}: ${located.message}` }
    target = { kind: "file", path: located.real }
    allowFile = (path) => files.locate(context.chatId, path).ok
  }
  if (!png) {
    try {
      png = await deps.capture({ target, width: viewport.width, height: viewport.height, fullPage: args.fullPage === true, allowFile, isAllowedUrlHost, signal })
    } catch (error) {
      // No browser here: a localhost page is photographed by the owner's open Gora window instead
      const local = target.kind === "url" && isLoopbackHostname(new URL(target.url).hostname)
      if (!local) return { ok: false, error: `Screenshot failed: ${error instanceof Error ? error.message : String(error)}` }
      const shot = await viaWindow(target.kind === "url" ? target.url : null)
      if (!Buffer.isBuffer(shot)) return shot
      png = shot
    }
  }
  const written = files.writeScratchFile(context.chatId, { name: `${createScreenshotName(args.name)}.png`, base64: png.toString("base64") })
  if (!written.ok) return { ok: false, error: written.message }
  const imported = await files.importFile(context.chatId, written.path)
  if (!imported.ok) return { ok: false, error: imported.message }
  const { assetId, name, mime, size, url, markdown } = imported.file
  return {
    ok: true,
    files: [{ assetId, name, mime, size, url, markdown }],
    markdown,
    path: written.path,
    instruction: "Include the markdown above in your reply so the user sees the screenshot.",
  }
}
