/**
 * One warm headless Chromium for the pictures of the canvas tool: started on the first picture, shared by all calls, closed when idle.
 * A few pages draw side by side; a page keeps its <head> (the embedded fonts, megabytes of them) and only the body is replaced.
 * Nothing but data: resources loads, and every picture has its own time limit.
 */
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connectCdp, type BrowserInstall } from "../chat-files/screenshot-tool"

export type Cdp = Awaited<ReturnType<typeof connectCdp>>
export interface Launched { cdp: Cdp; kill: () => void }
export interface PageSize { width: number; height: number; scale: number }
export interface CanvasPage {
  evaluate: <T = unknown>(expression: string) => Promise<T>
  resize: (height: number) => Promise<void>
  /** The whole page as it is drawn, or a band of it (`top` and `height` in page units), which may lie below the window. */
  screenshot: (band?: { top: number; height: number }) => Promise<Buffer>
}

const SETTLE = `(async () => { document.body.offsetHeight; const urls = new Set()
for (const e of document.querySelectorAll('*')) { const s = getComputedStyle(e); for (const v of [s.backgroundImage, s.webkitMaskImage]) if (v && v !== 'none') for (const m of v.matchAll(/url\\("((?:[^"\\\\]|\\\\.)*)"\\)/g)) urls.add(m[1].replace(/\\\\(.)/g, '$1')) }
const decode = (i) => i.decode().catch(() => 0)
await Promise.all([document.fonts ? document.fonts.ready : 0, ...[...document.images].map(decode), ...[...urls].map((u) => { const i = new Image(); i.src = u; return decode(i) })])
await new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(r)); setTimeout(r, 200) })
return 1 })()`

const BODY_OPEN = "</head><body>", BODY_CLOSE = "</body></html>"

async function launchChromium(browser: BrowserInstall): Promise<Launched> {
  const profileDir = mkdtempSync(join(tmpdir(), "gora-canvas-"))
  const args = ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--disable-extensions", "--disable-background-timer-throttling", "--disable-renderer-backgrounding", "--disable-backgrounding-occluded-windows", "--host-resolver-rules=MAP * ~NOTFOUND", "--remote-debugging-port=0", `--user-data-dir=${profileDir}`]
  if (!browser.headlessShell) args.unshift("--headless=new")
  const libs = browser.libraryPaths.join(":")
  const child = spawn(browser.executable, [...args, "about:blank"], {
    stdio: ["ignore", "ignore", "pipe"],
    detached: process.platform !== "win32",
    env: { ...process.env, ...(libs ? { LD_LIBRARY_PATH: [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {}) },
  })
  let gone = false
  const kill = (): void => {
    if (gone) return
    gone = true
    process.removeListener("exit", kill)
    try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL") } catch { try { child.kill("SIGKILL") } catch { /* gone */ } }
    try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 3 }) } catch { /* left in the temp folder */ }
  }
  process.once("exit", kill)
  try {
    const wsUrl = await new Promise<string>((resolve, reject) => {
      let log = ""
      const timer = setTimeout(() => reject(new Error("the browser did not start")), 15_000)
      child.stderr!.on("data", (chunk) => {
        log = (log + String(chunk)).slice(-4000)
        const match = /DevTools listening on (ws:\/\/\S+)/.exec(log)
        if (match) { clearTimeout(timer); resolve(match[1]!) }
      })
      child.on("error", (error) => { clearTimeout(timer); reject(new Error(`the browser did not start: ${error.message}`)) })
      child.on("exit", (code) => { clearTimeout(timer); reject(new Error(`the browser exited (${code}) before it was ready: ${log.trim().split("\n").slice(-2).join(" ")}`)) })
    })
    child.unref()
    return { cdp: await connectCdp(wsUrl), kill }
  } catch (error) { kill(); throw error }
}

interface Tab { targetId: string; sessionId: string; head: string | null }
interface Instance { launched: Launched; idle: Tab[]; dead: boolean }

export function createCanvasBrowser(opts: { launch?: (browser: BrowserInstall) => Promise<Launched>; parallel?: number; pictureMs?: number; idleMs?: number } = {}) {
  const launch = opts.launch ?? launchChromium
  const parallel = opts.parallel ?? 4
  const pictureMs = opts.pictureMs ?? 30_000
  const idleMs = opts.idleMs ?? 90_000
  let current: { key: string; instance: Promise<Instance> } | null = null
  let running = 0
  const queue: Array<() => void> = []
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  function drop(instance: Instance): void {
    if (instance.dead) return
    instance.dead = true
    instance.launched.cdp.close()
    instance.launched.kill()
  }

  async function close(): Promise<void> {
    clearTimeout(idleTimer)
    const was = current
    current = null
    if (was) await was.instance.then(drop, () => undefined)
  }

  async function start(browser: BrowserInstall): Promise<Instance> {
    const launched = await launch(browser)
    const instance: Instance = { launched, idle: [], dead: false }
    launched.cdp.on("Fetch.requestPaused", (params, sessionId) => {
      const allowed = /^(data|about|blob):/i.test(String(params.request?.url ?? ""))
      void launched.cdp.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest", { requestId: params.requestId, ...(allowed ? {} : { errorReason: "AccessDenied" }) }, sessionId).catch(() => undefined)
    })
    return instance
  }

  async function instanceFor(browser: BrowserInstall): Promise<Instance> {
    // looked at again after every wait: another picture may have replaced the browser meanwhile
    for (let held = current; held; held = current) {
      if (held.key !== browser.executable) { void close(); break }
      const found = await held.instance
      if (!found.dead) return found
      if (current === held) break
    }
    const next = { key: browser.executable, instance: start(browser) }
    current = next
    next.instance.catch(() => { if (current === next) current = null })
    return next.instance
  }

  async function openTab(instance: Instance): Promise<Tab> {
    const { cdp } = instance.launched
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", newWindow: true })
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true })
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId)
    await cdp.send("Page.enable", {}, sessionId)
    return { targetId, sessionId, head: null }
  }

  async function draw<T>(instance: Instance, tab: Tab, html: string, size: PageSize, work: (page: CanvasPage) => Promise<T>): Promise<T> {
    const { cdp } = instance.launched
    const send = <R = any>(method: string, params?: object) => cdp.send<R>(method, params, tab.sessionId)
    const evaluate = async <R>(expression: string): Promise<R> => {
      const r = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true })
      if (r.exceptionDetails) throw new Error(`the page script failed: ${r.exceptionDetails.text ?? "error"}`)
      return r.result?.value as R
    }
    const metrics = (height: number) => send("Emulation.setDeviceMetricsOverride", { width: size.width, height, deviceScaleFactor: Math.min(4, Math.max(0.1, size.scale)), mobile: false })
    await metrics(size.height)
    const at = html.indexOf(BODY_OPEN)
    const head = at >= 0 && html.endsWith(BODY_CLOSE) ? html.slice(0, at) : null
    if (head !== null && tab.head === head) {
      await evaluate(`document.body.innerHTML = ${JSON.stringify(html.slice(at + BODY_OPEN.length, -BODY_CLOSE.length))}; window.scrollTo(0, 0); 1`)
    } else {
      const tree = await send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree")
      await send("Page.setDocumentContent", { frameId: tree.frameTree.frame.id, html })
      tab.head = head
    }
    await evaluate(SETTLE)
    return work({
      evaluate,
      resize: async (height) => { await metrics(height); await evaluate(SETTLE) },
      screenshot: async (band) => Buffer.from((await send<{ data: string }>("Page.captureScreenshot", band
        ? { format: "png", captureBeyondViewport: true, clip: { x: 0, y: band.top, width: size.width, height: band.height, scale: 1 } }
        : { format: "png" })).data, "base64"),
    })
  }

  /** A tab that may be stuck is thrown away; a browser that does not even answer that goes with it. */
  async function discard(instance: Instance, tab: Tab): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const answered = await Promise.race([
      instance.launched.cdp.send("Target.closeTarget", { targetId: tab.targetId }).then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 2000) }),
    ])
    clearTimeout(timer)
    if (!answered) drop(instance)
  }

  async function once<T>(browser: BrowserInstall, html: string, size: PageSize, work: (page: CanvasPage) => Promise<T>): Promise<{ value: T } | { error: unknown; browserDied: boolean }> {
    let instance: Instance
    try { instance = await instanceFor(browser) } catch (error) { return { error, browserDied: false } }
    let tab: Tab | undefined
    let late = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { late = true; reject(new Error(`the picture timed out after ${Math.round(pictureMs / 1000)} s`)) }, pictureMs) })
    try {
      const job = (async () => {
        // a tab that already holds these fonts, else any
        const found = instance.idle.findIndex((t) => t.head !== null && html.startsWith(t.head + BODY_OPEN))
        tab = found >= 0 ? instance.idle.splice(found, 1)[0] : instance.idle.pop()
        tab ??= await openTab(instance)
        return draw(instance, tab, html, size, work)
      })()
      job.catch(() => undefined)
      const value = await Promise.race([job, deadline])
      instance.idle.push(tab!)
      return { value }
    } catch (error) {
      const died = !late && /browser closed/.test(error instanceof Error ? error.message : String(error))
      if (died) drop(instance)
      else if (tab) await discard(instance, tab)
      else if (late) drop(instance)
      return { error, browserDied: died || (!late && instance.dead) }
    } finally { clearTimeout(timer) }
  }

  async function picture<T>(browser: BrowserInstall, html: string, size: PageSize, work: (page: CanvasPage) => Promise<T>): Promise<T> {
    if (running >= parallel) await new Promise<void>((resolve) => queue.push(resolve))
    else running++
    clearTimeout(idleTimer)
    try {
      let r = await once(browser, html, size, work)
      // another picture's trouble took the browser down: this one is drawn again in a new one
      if ("error" in r && r.browserDied) r = await once(browser, html, size, work)
      if ("error" in r) throw r.error
      return r.value
    } finally {
      const next = queue.shift()
      if (next) next()
      else if (--running === 0) { idleTimer = setTimeout(() => void close(), idleMs); idleTimer.unref?.() }
    }
  }

  return { picture, close, parallel }
}

export const canvasBrowser = createCanvasBrowser()
