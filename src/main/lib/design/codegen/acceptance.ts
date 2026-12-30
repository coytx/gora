/**
 * Acceptance of generated code against its frames (spec-chain 3.5): the generated page of every frame is built (esbuild + the
 * Tailwind CLI), opened in the headless Chromium of the screenshot tool at the frame's exact viewport with the sample data of the
 * frame, and compared with the board's own PNG: the share of different pixels, and the box of every node (`data-gora-node`)
 * against the box the browser laid out for the board. Defaults: at most 1.5% different pixels and no node off by more than 4 px.
 * Needs a project (or a scratch folder) where `react`, `react-dom`, `esbuild` and `tailwindcss` (+ its CLI) are installed.
 */
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { captureDetailed, findBrowser, type BrowserInstall } from "../../chat-files/screenshot-tool"
import { presentationFontCss } from "../../presentations/fonts"
import type { CanvasDocument } from "../../../../shared/design-canvas/model"
import { measureBoard } from "../canvas-png"
import { withDesignLock } from "../store"
import { generate, type CodegenOptions, type GeneratedScreen, type GeneratedView } from "./generate"
import { writeGenerated } from "./write"

export const ACCEPT_DEFAULTS = { pixelRatio: 0.015, boxPx: 4 } as const
export const ACCEPTANCE_PATH = ".gora/design/codegen/acceptance.json"

export interface AcceptanceThresholds { pixelRatio: number; boxPx: number }
export interface BoxDeviation { id: string; px: number; frame: [number, number, number, number]; build: [number, number, number, number] }
export interface FrameAcceptance {
  screen: string
  board: string
  dev: string
  width: number
  height: number
  pixelRatio: number
  boxMax: number
  boxesCompared: number
  boxesOver: BoxDeviation[]
  /** Frame ids with no element in the build (inside an inlined subtree or hidden): not an error, counted. */
  boxesMissing: number
  pass: boolean
  thresholds: AcceptanceThresholds
}
export interface AcceptanceReport {
  generator: string
  at: string
  pass: boolean
  screens: Array<{ key: string; hash: string; pass: boolean; frames: FrameAcceptance[] }>
}
export interface FrameShots { screen: string; board: string; dev: string; frame: Buffer; build: Buffer; diff: Buffer; sheet: Buffer }

export interface AcceptanceInput {
  doc: CanvasDocument
  /** An empty scratch folder the app is generated into. */
  workDir: string
  /** The folder whose `node_modules` holds react, react-dom, esbuild and @tailwindcss/cli (linked into `workDir`). */
  modulesFrom: string
  codegen?: CodegenOptions
  media?: (src: string) => { bytes: Uint8Array; ext: string } | null
  thresholds?: Partial<AcceptanceThresholds>
  browser?: BrowserInstall | null
  /** Keep to these screens. */
  only?: readonly string[]
  /** Called with every frame's pictures (frame, build, diff, side by side). */
  onShots?: (s: FrameShots) => void | Promise<void>
}

function run(cmd: string, args: string[], cwd: string, timeoutMs = 120_000): Promise<{ code: number; out: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", (c) => { out += String(c) })
    child.stderr.on("data", (c) => { out += String(c) })
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
    child.on("close", (code) => { clearTimeout(timer); resolveRun({ code: code ?? 1, out: out.slice(-4000) }) })
    child.on("error", (e) => { clearTimeout(timer); resolveRun({ code: 1, out: String(e) }) })
  })
}

const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString("base64")}`

const BOXES = `(() => { const all = [...document.querySelectorAll('[data-gora-node]')]; const root = all[0]; if (!root) return { boxes: {}, rendered: false }; const o = root.getBoundingClientRect(); const boxes = {}; for (const e of all) { const k = e.getAttribute('data-gora-node'); if (k in boxes) continue; const r = e.getBoundingClientRect(); boxes[k] = [r.left - o.left, r.top - o.top, r.width, r.height] } return { boxes, rendered: true } })()`

/** The compare page: the frame and the build side by side with the difference; returns the numbers and the sheet. */
function comparePage(frame: Buffer, build: Buffer): string {
  return `<!doctype html><meta charset="utf-8"><body style="margin:0"><script>
window.__result = (async () => {
  const load = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src })
  const [a, b] = await Promise.all([load(${JSON.stringify(dataUrl(frame))}), load(${JSON.stringify(dataUrl(build))})])
  const w = Math.max(a.width, b.width), h = Math.max(a.height, b.height)
  const draw = (img) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d', { willReadFrequently: true }); x.fillStyle = '#fff'; x.fillRect(0, 0, w, h); x.drawImage(img, 0, 0); return { c, x, d: x.getImageData(0, 0, w, h) } }
  const A = draw(a), B = draw(b)
  const D = document.createElement('canvas'); D.width = w; D.height = h
  const dx = D.getContext('2d'); const out = dx.createImageData(w, h)
  let diff = 0
  for (let i = 0; i < A.d.data.length; i += 4) {
    const m = Math.max(Math.abs(A.d.data[i] - B.d.data[i]), Math.abs(A.d.data[i + 1] - B.d.data[i + 1]), Math.abs(A.d.data[i + 2] - B.d.data[i + 2]))
    if (m > 32) { diff++; out.data[i] = 255; out.data[i + 1] = 40; out.data[i + 2] = 60; out.data[i + 3] = 255 }
    else { const g = 255 - (255 - A.d.data[i + 1]) * 0.25; out.data[i] = g; out.data[i + 1] = g; out.data[i + 2] = g; out.data[i + 3] = 255 }
  }
  dx.putImageData(out, 0, 0)
  const gap = 16, label = 22
  const S = document.createElement('canvas'); S.width = w * 3 + gap * 4; S.height = h + label + gap * 2
  const sx = S.getContext('2d'); sx.fillStyle = '#e5e7eb'; sx.fillRect(0, 0, S.width, S.height); sx.fillStyle = '#111827'; sx.font = '14px sans-serif'
  const panels = [['frame', A.c], ['build', B.c], ['diff', D]]
  panels.forEach(([name, c], i) => { const x0 = gap + i * (w + gap); sx.fillText(name, x0, 17); sx.drawImage(c, x0, label) })
  return { w, h, diff, total: w * h, diffPng: D.toDataURL('image/png'), sheet: S.toDataURL('image/png') }
})()
</script>`
}

async function compare(frame: Buffer, build: Buffer, browser: BrowserInstall, dir: string): Promise<{ ratio: number; diff: Buffer; sheet: Buffer }> {
  const file = join(dir, `compare-${Date.now()}-${Math.round(Math.random() * 1e6)}.html`)
  await writeFile(file, comparePage(frame, build))
  try {
    const got = await captureDetailed({
      target: { kind: "file", path: file }, width: 400, height: 300, fullPage: false, allowFile: (p) => p === file, isAllowedUrlHost: async () => false,
      evaluate: "window.__result", timeoutMs: 90_000,
    }, browser)
    const r = got.evaluated as { diff: number; total: number; diffPng: string; sheet: string }
    const png = (u: string): Buffer => Buffer.from(u.slice(u.indexOf(",") + 1), "base64")
    return { ratio: r.total ? r.diff / r.total : 1, diff: png(r.diffPng), sheet: png(r.sheet) }
  } finally { await rm(file, { force: true }) }
}

export async function runAcceptance(input: AcceptanceInput): Promise<AcceptanceReport> {
  const browser = input.browser === undefined ? findBrowser() : input.browser
  if (!browser) throw new Error("no headless browser is installed on this machine")
  const thresholds: AcceptanceThresholds = { ...ACCEPT_DEFAULTS, ...input.thresholds }
  const work = resolve(input.workDir)
  await mkdir(work, { recursive: true })
  const modules = join(resolve(input.modulesFrom), "node_modules")
  if (!existsSync(join(work, "node_modules"))) await symlink(modules, join(work, "node_modules"))
  const bin = (name: string): string => join(modules, ".bin", name)

  // 1. generate with node ids and write the app
  const result = generate(input.doc, { ...input.codegen, nodeIds: true, media: input.media ?? input.codegen?.media, only: input.only ?? input.codegen?.only })
  await writeGenerated(work, result, { force: true })
  await writeFile(join(work, "tsconfig.json"), JSON.stringify({ compilerOptions: { jsx: "react-jsx", baseUrl: ".", paths: { "@/*": ["src/*"] }, strict: true, module: "esnext", moduleResolution: "bundler", target: "es2022", skipLibCheck: true }, include: ["src"] }, null, 2))

  // 2. the stylesheet (scans the generated sources)
  const css = await run(bin("tailwindcss"), ["-i", "src/styles/globals.css", "-o", "out/styles.css"], work)
  if (css.code !== 0) throw new Error(`tailwind failed: ${css.out}`)
  let styles = await readFile(join(work, "out/styles.css"), "utf8")
  const mediaUrl = (path: string): string | null => {
    const f = result.files.find((x) => x.path === `public${path}`)
    return f && typeof f.content !== "string" ? `data:${path.endsWith(".woff2") ? "font/woff2" : `image/${path.endsWith(".jpg") ? "jpeg" : path.split(".").pop()}`};base64,${Buffer.from(f.content).toString("base64")}` : null
  }
  styles = styles.replace(/url\(['"]?(\/(?:media|fonts)\/[^'")]+)['"]?\)/g, (m, p: string) => { const u = mediaUrl(p); return u ? `url("${u}")` : m })

  const report: AcceptanceReport = { generator: result.manifest.generator, at: new Date().toISOString(), pass: true, screens: [] }
  const boards = new Map(input.doc.boards.map((b) => [b.header.id, b]))
  const mediaFor = (src: string): string | null => { const m = (input.media ?? input.codegen?.media)?.(src); return m ? `data:image/${m.ext === "jpg" ? "jpeg" : m.ext};base64,${Buffer.from(m.bytes).toString("base64")}` : null }

  for (const screen of result.screens as GeneratedScreen[]) {
    const frames: FrameAcceptance[] = []
    for (const view of screen.views as GeneratedView[]) {
      const board = boards.get(view.board)!
      // 3. build the page of this view
      const entry = `src/harness-${view.exportName}.tsx`
      await writeFile(join(work, entry), `import { createRoot } from "react-dom/client"\nimport { ${view.exportName} } from "@/${screen.dir.replace(/^src\//, "")}/Screen.view"\nimport { sample } from "@/${screen.dir.replace(/^src\//, "")}/Screen.fixtures"\ncreateRoot(document.getElementById("root")!).render(<${view.exportName} data={sample as never} />)\n`)
      const js = join("out", `${view.exportName}.js`)
      const built = await run(bin("esbuild"), [entry, "--bundle", "--format=iife", "--jsx=automatic", `--outfile=${js}`, "--define:process.env.NODE_ENV=\"production\"", "--alias:@=./src", "--log-level=error"], work)
      if (built.code !== 0) throw new Error(`esbuild failed for ${view.exportName}: ${built.out}`)
      const script = (await readFile(join(work, js), "utf8")).replace(/<\/script/gi, "<\\/script")
      const page = join(work, `out/${view.exportName}.html`)
      await writeFile(page, `<!doctype html><html data-theme="${input.codegen?.theme ?? "light"}"><head><meta charset="utf-8"><style>${presentationFontCss()}html,body{margin:0;padding:0}${styles}</style></head><body><div id="root"></div><script>${script}</script></body></html>`)
      // 4. the frame and the build
      const frame = await measureBoard(board, { doc: input.doc, theme: input.codegen?.theme, media: mediaFor, fonts: input.codegen?.fonts?.families, extraFontCss: input.codegen?.fonts?.css }, browser)
      const built2 = await captureDetailed({ target: { kind: "file", path: page }, width: view.width, height: view.height, fullPage: false, allowFile: (p) => p === page, isAllowedUrlHost: async () => false, evaluate: BOXES, timeoutMs: 90_000 }, browser)
      const measured = built2.evaluated as { boxes: Record<string, [number, number, number, number]>; rendered: boolean }
      if (!measured.rendered) throw new Error(`${view.exportName} did not render`)
      // 5. compare
      const cmp = await compare(frame.png, built2.png, browser, work)
      const over: BoxDeviation[] = []
      let max = 0, compared = 0, missing = 0
      for (const [id, fb] of Object.entries(frame.boxes)) {
        const bb = measured.boxes[id]
        if (!bb) { if (fb.w > 0 && fb.h > 0) missing++; continue }
        compared++
        const px = Math.max(Math.abs(fb.x - bb[0]), Math.abs(fb.y - bb[1]), Math.abs(fb.w - bb[2]), Math.abs(fb.h - bb[3]))
        if (px > max) max = px
        if (px > thresholds.boxPx) over.push({ id, px: Math.round(px * 100) / 100, frame: [fb.x, fb.y, fb.w, fb.h].map(round2) as BoxDeviation["frame"], build: bb.map(round2) as BoxDeviation["build"] })
      }
      const fa: FrameAcceptance = {
        screen: screen.key, board: view.board, dev: view.dev, width: view.width, height: view.height, pixelRatio: Math.round(cmp.ratio * 10000) / 10000,
        boxMax: Math.round(max * 100) / 100, boxesCompared: compared, boxesOver: over.sort((a, b) => b.px - a.px).slice(0, 20), boxesMissing: missing,
        pass: cmp.ratio <= thresholds.pixelRatio && over.length === 0 && compared > 0 && missing <= Math.floor((compared + missing) * 0.5), thresholds,
      }
      frames.push(fa)
      await input.onShots?.({ screen: screen.key, board: view.board, dev: view.dev, frame: frame.png, build: built2.png, diff: cmp.diff, sheet: cmp.sheet })
    }
    const pass = frames.every((f) => f.pass)
    report.screens.push({ key: screen.key, hash: screen.hash, pass, frames })
    if (!pass) report.pass = false
  }
  return report
}
const round2 = (n: number): number => Math.round(n * 100) / 100

/** Where a project keeps the last report (the closing gate reads it). */
export async function saveAcceptance(root: string, report: AcceptanceReport): Promise<void> {
  const file = join(resolve(root), ACCEPTANCE_PATH)
  await withDesignLock(root, async () => {
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(report, null, 2)}\n`)
  })
}
export async function loadAcceptance(root: string): Promise<AcceptanceReport | null> {
  try { return JSON.parse(await readFile(join(resolve(root), ACCEPTANCE_PATH), "utf8")) as AcceptanceReport } catch { return null }
}
