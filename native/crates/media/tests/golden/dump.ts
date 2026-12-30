// Goldens for gora-media from the original TypeScript. Run with ts.sh; writes /golden/media/*.json.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, rmSync, symlinkSync, readdirSync, statSync, existsSync, truncateSync, mkdtempSync, lstatSync } from "node:fs"
import { join, dirname } from "node:path"
import { canvasFontCss, geistFontCss, presentationFontCss } from "/src/src/main/lib/presentations/fonts"
import { grainPng, importImage, importBoardImages } from "/src/src/main/lib/design/canvas-media-import"
import { MediaError } from "/src/src/main/lib/media-process/ffmpeg"
import { collectFontUsage, downloadGoogleFonts, ensureCanvasFonts, mergeFaces, parseGoogleCss, projectFonts, readFontManifest } from "/src/src/main/lib/design/figma-fonts"
import { attachShot, resolveShotPath, sniffImage, previewChatDirName } from "/src/src/main/lib/design/shots"
import { compareBoxes, figmaBoxes, runFidelity, readReport, readThumb, thumbKey } from "/src/src/main/lib/design/figma-fidelity"
import { decodePng, encodePng } from "/src/src/main/lib/design/png-raster"
import { externalizeInlineImages, storedImageDigest, base64Digest } from "/src/src/main/lib/chat-images"
import { parseBoard, serializeBoard } from "/src/src/shared/design-canvas/format"
import { boardDocumentHtml } from "/src/src/shared/design-canvas/render"

const OUT = "/golden/media"
mkdirSync(OUT, { recursive: true })
const sha = (d: string | Uint8Array): string => createHash("sha256").update(d).digest("hex")
const save = (name: string, v: unknown): void => { writeFileSync(join(OUT, name), JSON.stringify(v)); console.log(name, statSync(join(OUT, name)).size) }
let seed = 7
const rnd = (): number => { seed = (Math.imul(seed, 1103515245) + 12345) >>> 0; return seed / 4294967296 }
const int = (n: number): number => Math.floor(rnd() * n)
const pick = <T,>(a: readonly T[]): T => a[int(a.length)]!
const err = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const scratch = (): string => mkdtempSync("/tmp/media-")

async function fontsCss(): Promise<void> {
  const g = grainPng()
  save("static.json", { canvas: sha(canvasFontCss()), geist: sha(geistFontCss()), presentation: sha(presentationFontCss()), canvasLen: canvasFontCss().length, grain: g.toString("base64") })
}

// ---- media import ----
interface Spec { name: string; base64?: string; size?: number; dir?: boolean; ref?: string; run?: string }
async function mediaImport(): Promise<void> {
  const b64 = (s: string | number[]): string => Buffer.from(s as string).toString("base64")
  const png = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 1]
  const specs: Spec[] = []
  const svgs = ["<svg/>", "<svg>", "<svg x>", "  <SVG >", "\uFEFF<svg>", "\u00a0\u3000<svg\n>", "<?xml version=\"1.0\"?><svg>", "<?XML?>\n<Svg\t>", "<?xml?><?xml?><svg>",
    "<!-- a --><svg>", "<!-- a -->\n<!-- b\n -->  <svg>", "<!-- --!><svg>", "<!doctype svg><svg>", "<svgx>", "x<svg>", "<svg", "< svg>", "<\u017Fvg>", "<?xml?><!--x--><svg/>", "\u0085<svg>", "\u2028<svg>", "<!---->" + "<svg>", "<!-- <svg> -->", "<?xml a='>'?><svg>", ""]
  for (const s of svgs) specs.push({ name: "s.svg", base64: b64(s) })
  specs.push({ name: "bad-utf8", base64: b64([0xef, 0xbb, 0xbf, 0x3c, 0x73, 0x76, 0x67, 0x20, 0xff]) })
  specs.push({ name: "a.png", base64: b64(png) }, { name: "short.png", base64: b64(png.slice(0, 7)) }, { name: "a.jpg", base64: b64([0xff, 0xd8, 0xff, 0xe0, 1]) }, { name: "two", base64: b64([0xff, 0xd8]) })
  specs.push({ name: "a.gif", base64: b64("GIF89a....") }, { name: "a.webp", base64: b64("RIFF\0\0\0\0WEBPVP8 ") }, { name: "not.webp", base64: b64("RIFF\0\0\0\0WAVE") }, { name: "t.txt", base64: b64("hello") })
  specs.push({ name: "big.webp", base64: b64("RIFF\0\0\0\0WEBPVP8 "), size: 500 * 1024 }, { name: "keep.webp", base64: b64("RIFF\0\0\0\0WEBPVP8 "), size: 400 * 1024 })
  specs.push({ name: "huge.png", base64: b64(png), size: 61 * 1024 * 1024 }, { name: "max.png", base64: b64(png), size: 60 * 1024 * 1024 + 1 }, { name: "over.svg", base64: b64("<svg>"), size: 9 * 1024 * 1024 }, { name: "over.gif", base64: b64("GIF89a"), size: 8 * 1024 * 1024 + 1 })
  specs.push({ name: "folder", dir: true })
  // ffmpeg outcomes
  for (const run of ["ok", "fail", "missing-output", "too-big"]) {
    specs.push({ name: "r.png", base64: b64(png), run }, { name: "r-big.jpg", base64: b64([0xff, 0xd8, 0xff]), size: 9 * 1024 * 1024, run }, { name: "r-big.webp", base64: b64("RIFF\0\0\0\0WEBPVP8 "), size: 500 * 1024, run })
  }
  for (const ref of ["gora:grain", "GORA:Grain", "http://x/a.png", "ftp+x.y-1://a", "data:image/png;base64,AAAA", "DATA:x", "nothing.png", "/abs/nothing.png", "../x/../nothing.png"]) specs.push({ name: "", ref })
  const out: unknown[] = []
  for (const spec of specs) {
    const root = scratch()
    const src = scratch()
    let ref = spec.ref
    if (ref === undefined) {
      const p = join(src, spec.name)
      if (spec.dir) mkdirSync(p)
      else {
        writeFileSync(p, Buffer.from(spec.base64!, "base64"))
        if (spec.size) truncateSync(p, spec.size)
      }
      ref = p
    }
    const calls: string[][] = []
    const deps = {
      locate: (q: string) => (q.startsWith("/tmp/media-") && existsSync(q) ? { ok: true as const, real: q } : { ok: false as const, message: `no file ${q.replace(root, "<root>")}` }),
      run: async (_b: string, args: string[]) => {
        calls.push(args.map((a) => (a.startsWith("/tmp/") ? (a.endsWith("o.webp") ? "<out>" : "<in>") : a)))
        const outFile = args[args.length - 1]!
        if (spec.run === "ok") writeFileSync(outFile, "RIFFxxxxWEBPpacked")
        if (spec.run === "too-big") writeFileSync(outFile, Buffer.alloc(8 * 1024 * 1024 + 1))
        if (spec.run === undefined || spec.run === "fail") throw new MediaError("ffmpeg failed: boom")
        return { stdout: "", stderr: "" }
      },
    }
    let result: unknown
    try { result = { ref: await importImage(root, ref, deps) } } catch (e) { result = { error: err(e).replaceAll(src, "<src>").replaceAll(root, "<root>").replace(/\/tmp\/canvas-img-[A-Za-z0-9]+/g, "<tmp>") } }
    out.push({ ...spec, ref: spec.ref, result, calls })
    rmSync(root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true })
  }
  // boards
  const src = scratch(); const root = scratch()
  writeFileSync(join(src, "a.svg"), "<svg a='1'/>")
  writeFileSync(join(src, "b.gif"), "GIF89a-b")
  const img = (ref: unknown, extra: object = {}): object => ({ type: "IMAGE", imageRef: ref, scaleMode: "FILL", ...extra })
  const boards: unknown[] = []
  const refs = ["a.svg", "b.gif", "missing.png", "media/abc.png", "fig:123", join(src, "a.svg"), "gora:grain", "http://no"]
  const cache = new Map<string, string>()
  const deps = { locate: (q: string) => { const p = q.startsWith("/") ? q.replace(root, src) : q; return q.startsWith("/") && existsSync(p) ? { ok: true as const, real: p } : { ok: false as const, message: `no such file: ${q.startsWith("/") ? "<abs>" : q}` } } }
  for (let i = 0; i < 40; i++) {
    const paints = (): object[] => Array.from({ length: int(3) }, () => (rnd() < 0.7 ? img(pick(refs), rnd() < 0.3 ? { opacity: 0.5, custom: 1 } : {}) : { type: "SOLID", color: "#000000" }))
    const header = { id: `b${i}`, name: "B", page: "p1", x: 0, y: 0 }
    const nodes: Record<string, unknown>[] = [{ id: `b${i}`, type: "FRAME", name: "B", w: 100, h: 100 }]
    for (let j = 0; j < int(5); j++) {
      const n: Record<string, unknown> = { id: `n${j}`, type: pick(["RECTANGLE", "INSTANCE"]), name: "n", p: `b${i}` }
      if (rnd() < 0.6) n.fills = paints()
      if (rnd() < 0.3) n.strokes = paints()
      if (n.type === "INSTANCE" && rnd() < 0.7) n.overrides = { x: { fills: paints() }, "2": { strokes: paints(), name: "k" }, y: { name: "z" }, z: { fills: "no", strokes: null } }
      nodes.push(n)
    }
    const text = [header, ...nodes].map((l) => JSON.stringify(l)).join("\n") + "\n"
    const parsed = parseBoard(text)
    if (!parsed.board) { boards.push({ text, bad: true }); continue }
    const r = await importBoardImages(root, parsed.board, deps, cache)
    boards.push({ text, out: serializeBoard(r.board), changed: r.board !== parsed.board, stored: r.stored.map((s) => ({ from: s.from.replace(src, "<src>"), ref: s.ref })), errors: r.errors.map((e) => ({ ...e, ref: e.ref.replace(src, "<src>") })) })
  }
  save("media-import.json", { specs: out, boards, src })
  rmSync(src, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true })
}

// ---- fonts ----
type Canned = { ok: boolean; body?: string; base64?: string; throws?: boolean; size?: number }
function cssOf(family: string, faces: Array<{ subset?: string; weight?: string; style?: string; url?: string; range?: string }>): string {
  return faces.map((f) => `${f.subset ? `/* ${f.subset} */\n` : ""}@font-face {\n  font-family: '${family}';\n${f.style ? `  font-style: ${f.style};\n` : ""}${f.weight !== undefined ? `  font-weight: ${f.weight};\n` : ""}${f.url !== undefined ? `  src: url(${f.url}) format('woff2');\n` : ""}${f.range !== undefined ? `  unicode-range: ${f.range};\n` : ""}}\n`).join("")
}
async function fonts(): Promise<void> {
  const cssCases = [
    "", "@font-face{}", "@font-face { src: url('a') }", "/* latin */@font-face{src:url(\"b\")}", "/*  latin-ext  */ \n @font-face\u00a0{ font-weight : bold ; src:url( c ) }",
    "/* вьетнам */@font-face{src:url(d)}", "/* a */ /* b */ @font-face{font-style: italic;src:url(e);unicode-range: ;}", "@font-face{font-weight:100 900;font-style:oblique;src:url(f g);unicode-range:U+1}",
    "@font-face{src: url(a)} @font-face{src: url()} @font-face{src:url(')} @font-face{unicode-range:U+2\n;font-weight:  ;src:url(h)}", "@font-face{a{src:url(i)}}", "@font-face{font-weight:x400y 7;src:url(j)}",
    cssOf("Inter", [{ subset: "cyrillic", style: "italic", weight: "100 900", url: "https://fonts.gstatic.com/s/a.woff2", range: "U+0301, U+0400-045F" }, { subset: "latin", style: "normal", weight: "400", url: "https://fonts.gstatic.com/s/b.woff2" }, { url: "https://x/c" }]),
  ]
  const css = cssCases.map((c) => ({ css: c, out: parseGoogleCss(c) }))
  const merge: unknown[] = []
  for (let i = 0; i < 300; i++) {
    const faces = Array.from({ length: int(6) }, () => ({ file: pick(["a", "b"]), weight: pick(["400", "700", "100 900", "", " ", "400  700", "abc", "300 500"]), style: pick(["normal", "italic"] as const), subset: pick(["latin", "cyrillic"]), ...(rnd() < 0.4 ? { range: pick(["U+1", "U+2", ""]) } : {}) }))
    merge.push({ faces, out: mergeFaces(faces) })
  }

  const G = "https://fonts.gstatic.com/s/"
  const q = (fam: string): string => `https://fonts.googleapis.com/css2?family=${fam}&display=swap`
  const bytes = (s: string): Canned => ({ ok: true, base64: Buffer.from(s).toString("base64") })
  const world: Record<string, Canned> = {
    [q("Inter:wght@400;700")]: { ok: true, body: cssOf("Inter", [{ subset: "latin", weight: "100 900", url: `${G}inter-latin.woff2`, range: "U+0000-00FF" }, { subset: "vietnamese", weight: "400", url: `${G}viet.woff2` }, { subset: "cyrillic", weight: "100 900", url: `${G}inter-cyr.woff2`, range: "U+0400-045F" }]) },
    [q("Inter:ital,wght@0,400;1,400")]: { ok: true, body: cssOf("Inter", [{ subset: "latin", weight: "400", style: "italic", url: `${G}inter-it.woff2` }]) },
    [q("Inter:wght@900")]: { ok: false },
    [q("Inter:wght@400;700") + "x"]: { ok: false },
    [q("Playfair+Display:wght@600")]: { throws: true },
    [q("Playfair+Display:wght@400;700")]: { ok: true, body: cssOf("Playfair", [{ subset: "latin", weight: "400", url: `${G}pf.woff2` }, { subset: "latin", weight: "700", url: `${G}pf.woff2` }, { subset: "latin-ext", weight: "700", url: "http://fonts.gstatic.com/s/plain.woff2" }, { subset: "cyrillic", weight: "700", url: "https://evil.example/x.woff2" }, { subset: "cyrillic-ext", weight: "700", url: "https://FONTS.gstatic.com:443/s/caps.woff2" }]) },
    [q("Roboto")]: { ok: true, body: cssOf("Roboto", [{ weight: "400", url: `${G}rob.woff2`, range: "U+1;}body{" }]) },
    [q("Шрифт+Ё:wght@400")]: { ok: false },
    [q(`${encodeURIComponent("Шрифт Ё").replace(/%20/g, "+")}:wght@400`)]: { ok: true, body: cssOf("x", [{ subset: "latin", weight: "400", url: `${G}ru.woff2` }]) },
    [q("Broken:wght@400")]: { ok: true, body: cssOf("Broken", [{ subset: "latin", weight: "400", url: `${G}gone.woff2` }, { subset: "cyrillic", weight: "400", url: `${G}empty.woff2` }, { subset: "latin-ext", weight: "400", url: `${G}toobig.woff2` }, { subset: "cyrillic-ext", weight: "400", url: `${G}throw.woff2` }, { subset: "latin", weight: "400", url: "not a url" }]) },
    [q("Many:wght@400")]: { ok: true, body: cssOf("Many", Array.from({ length: 90 }, (_, i) => ({ subset: "latin", weight: "400", url: `${G}many${i}.woff2` }))) },
    [`${G}inter-latin.woff2`]: bytes("wOF2-latin"), [`${G}inter-cyr.woff2`]: bytes("wOF2-cyr"), [`${G}inter-it.woff2`]: bytes("wOF2-it"), [`${G}pf.woff2`]: bytes("wOF2-pf"),
    ["https://FONTS.gstatic.com:443/s/caps.woff2"]: bytes("wOF2-caps"), [`${G}rob.woff2`]: bytes("wOF2-rob"), [`${G}ru.woff2`]: bytes("wOF2-ru"),
    [`${G}gone.woff2`]: { ok: false }, [`${G}empty.woff2`]: bytes(""), [`${G}toobig.woff2`]: { ok: true, size: 3 * 1024 * 1024 + 1 }, [`${G}throw.woff2`]: { throws: true },
    ...Object.fromEntries(Array.from({ length: 90 }, (_, i) => [`${G}many${i}.woff2`, bytes(`m${i}`)])),
  }
  const use = (family: string, weights: number[] = [400], italic = false) => ({ family, weights, italic })
  const scenarios: unknown[] = []
  const run = async (name: string, steps: Array<{ uses?: ReturnType<typeof use>[]; ensure?: unknown; manifest?: string }>): Promise<void> => {
    const root = scratch()
    const done: unknown[] = []
    for (const step of steps) {
      const requests: Array<{ url: string; headers?: unknown }> = []
      const fetchImpl = (async (url: string, init?: RequestInit) => {
        requests.push({ url, ...(init?.headers ? { headers: init.headers } : {}) })
        const c = world[url] ?? { ok: false }
        if (c.throws) throw new Error("net")
        const body = c.size ? Buffer.alloc(c.size) : c.base64 !== undefined ? Buffer.from(c.base64, "base64") : Buffer.from(c.body ?? "")
        return { ok: c.ok, text: async () => body.toString("utf8"), arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) }
      }) as unknown as typeof fetch
      if (step.manifest !== undefined) {
        mkdirSync(join(root, ".gora/design/canvas/media/fonts"), { recursive: true })
        writeFileSync(join(root, ".gora/design/canvas/media/fonts/fonts.json"), step.manifest)
      }
      const progress: number[][] = []
      let result: unknown = null
      try {
        if (step.uses) result = await downloadGoogleFonts(root, step.uses, { fetchImpl }, (a, b) => progress.push([a, b]))
        else if (step.ensure) result = await ensureCanvasFonts(root, step.ensure as never, { fetchImpl })
      } catch (e) { result = { error: "threw" } }
      const dir = join(root, ".gora/design/canvas/media/fonts")
      const files = existsSync(dir) ? readdirSync(dir).sort() : []
      let project: unknown
      try { const p = await projectFonts(root); project = { css: sha(p.css), len: p.css.length, families: p.families } } catch { project = { error: "threw" } }
      done.push({ ...step, requests, progress, result, files, manifest_after: files.includes("fonts.json") ? readFileSync(join(dir, "fonts.json"), "utf8") : null, read: await readFontManifest(root), project })
    }
    scenarios.push({ name, steps: done })
    rmSync(root, { recursive: true, force: true })
  }
  await run("basic", [{ uses: [use("Inter", [400, 700]), use("Nonexistent Sans"), use("x/../../etc"), use(""), use("a".repeat(61))] }, { uses: [use("Inter", [400])] }, { uses: [use("Inter", [400], true)] }, { uses: [use("Inter", [900])] }, { uses: [use("Inter", [], true)] }])
  await run("fallbacks", [{ uses: [use("Playfair Display", [600]), use("Roboto", [500]), use("Шрифт Ё"), use("Broken"), use("Inter", [400], true)] }, { uses: [use("Broken"), use("Playfair Display", [400, 700])] }])
  await run("many", [{ uses: [use("Many"), use("Inter", [400, 700])] }])
  await run("manifest", [
    { manifest: JSON.stringify({ v: 1, families: { "10": { faces: [] }, Old: { faces: [{ file: "000000000000.woff2", weight: "400", style: "normal", subset: "latin" }], extra: 1 }, "2": { faces: [{ weight: "1 2", zz: 1, file: "../x" }] } }, missing: ["zz", "Inter", "Ab"], other: true }), uses: [use("Inter", [400, 700]), use("aaa")] },
    { manifest: "{\"v\":2,\"families\":{},\"missing\":[]}", uses: [use("bbb")] },
    { manifest: "nonsense", uses: [] },
    { manifest: "{\"v\":1.0,\"families\":{\"A\":{\"faces\":[]}},\"missing\":\"x\"}", uses: [use("Ωmega"), use("Z"), use("a")] },
  ])
  const doc = { variables: { collections: [{ id: "c", name: "c", defaultModeId: "m", modes: [], variables: [
    { id: "1", name: "font.display", type: "STRING", values: { m: " Inter " } }, { id: "2", name: "font.body", type: "STRING", values: { x: "Playfair Display" } }, { id: "3", name: "font.mono", type: "STRING", values: { m: "Geist" } }, { id: "4", name: "font.other", type: "STRING", values: { m: "Roboto" } }, { id: "5", name: "font.body", type: "FLOAT", values: { m: 3 } },
  ] }] }, boards: [{ header: {}, nodes: [{ id: "t", type: "TEXT", name: "t", style: { fontFamily: "Inter", fontWeight: 300, italic: true } }, { id: "u", type: "TEXT", name: "t", style: { fontFamily: "Roboto", fontWeight: 950 } }] }] }
  await run("ensure", [{ ensure: doc }, { ensure: doc }])
  // projectFonts budget and refusals
  const root = scratch()
  const dir = join(root, ".gora/design/canvas/media/fonts")
  mkdirSync(dir, { recursive: true })
  const faces = []
  for (let i = 0; i < 8; i++) { const f = `${String(i).repeat(12)}.woff2`; writeFileSync(join(dir, f), Buffer.alloc(i === 6 ? 3 * 1024 * 1024 + 1 : i === 7 ? 0 : 3 * 1024 * 1024, i)); faces.push({ file: f, weight: "400", style: "normal", subset: "latin", range: "U+0, U+1-2" }) }
  symlinkSync(join(dir, faces[0]!.file), join(dir, "aaaaaaaaaaaa.woff2"))
  const manifest = JSON.stringify({ v: 1, families: { "Bad'};<": { faces: [{ file: "aaaaaaaaaaaa.woff2", weight: "400", style: "normal", subset: "x" }, faces[6], faces[7]] }, B: { faces: [...faces.slice(0, 4), faces[0]] }, C: { faces: [faces[1], faces[4], faces[5]] } }, missing: [] })
  writeFileSync(join(dir, "fonts.json"), manifest)
  const p = await projectFonts(root)
  save("fonts.json", { css, merge, world: Object.fromEntries(Object.entries(world)), scenarios, budget: { manifest, css: sha(p.css), len: p.css.length, families: p.families } })
  rmSync(root, { recursive: true, force: true })
}

// ---- shots ----
async function shots(): Promise<void> {
  const top = scratch()
  const chat = "chat one/😀é"
  const preview = join(top, "preview")
  const own = join(preview, previewChatDirName(chat))
  mkdirSync(own, { recursive: true })
  mkdirSync(join(preview, "other"), { recursive: true })
  mkdirSync(join(preview, "linked-target"), { recursive: true })
  symlinkSync(join(preview, "linked-target"), join(preview, "linkchat"))
  writeFileSync(join(preview, "linked-target", "a.png"), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3])
  writeFileSync(join(own, "a.png"), png)
  writeFileSync(join(own, "a.jpg"), Buffer.from([0xff, 0xd8, 0xff, 1]))
  writeFileSync(join(own, "a.webp"), Buffer.from("RIFF1234WEBPxx"))
  writeFileSync(join(own, "a.gif"), Buffer.from("GIF89a"))
  writeFileSync(join(own, "short.png"), png.subarray(0, 7))
  writeFileSync(join(own, "empty.png"), "")
  writeFileSync(join(own, "big.png"), png); truncateSync(join(own, "big.png"), 8 * 1024 * 1024 + 1)
  writeFileSync(join(own, "max.png"), png); truncateSync(join(own, "max.png"), 8 * 1024 * 1024)
  writeFileSync(join(own, "..dots.png"), png)
  mkdirSync(join(own, "sub"))
  writeFileSync(join(own, "sub", "b.png"), png)
  writeFileSync(join(preview, "other", "o.png"), png)
  writeFileSync(join(top, "outside.png"), png)
  symlinkSync(join(own, "a.png"), join(own, "link.png"))
  symlinkSync(join(top, "outside.png"), join(own, "linkout.png"))
  symlinkSync(join(preview, "other"), join(own, "linkdir"))
  symlinkSync(own, join(top, "alias"))
  const roots = [join(top, "nowhere"), preview]
  const store = new Map<string, string>()
  const sqlite = { prepare: (sql: string) => ({ get: (k: string) => (store.has(k) ? { value: store.get(k) } : undefined), all: () => [], run: (k: string, v: string) => { store.set(k, v) } }) }
  const cases: unknown[] = []
  const paths = ["a.png", "a.jpg", "a.webp", "a.gif", "short.png", "empty.png", "big.png", "max.png", "..dots.png", "sub/b.png", "sub", "link.png", "linkout.png", "linkdir/o.png", "../other/o.png", "../../outside.png", "none.png", "", ".", "sub/../a.png", "a.png/", "a.png\u0000"].map((p) => (p ? `${own}/${p}` : ""))
  paths.push("relative.png", `${top}/alias/a.png`, `${top}/outside.png`, `${preview}/linked-target/a.png`, `${preview}/linkchat/a.png`, "/etc/passwd", `${preview}`, own)
  const assets = { createFromBufferSync: (i: { data: Buffer; name: string; mime?: string | null }) => { created.push({ name: i.name, mime: i.mime, len: i.data.length, sha: sha(i.data) }); return { id: "abcdefgh12345678", size: i.data.length, sha256: sha(i.data) } }, resolveFile: () => ({}), remove: () => true }
  let created: unknown[] = []
  const attach = async (extra: Record<string, unknown>): Promise<void> => {
    created = []
    const input = { projectId: "p", chatId: chat, screen: "screen:web/home.page", declaredStates: ["custom-one", "Bad"], state: "ready", viewport: "phone", theme: "light", path: `${own}/a.png`, ...extra }
    let out: unknown
    // a screen key that is not one is refused by the reference schema after the picture was stored: that step stays in Node
    try { await attachShot(input as never, { sqlite, assets: () => assets, previewRoots: () => roots }); out = { ok: created[0] } } catch (e) { out = (e as Error).name === "ZodError" ? { ok: created[0] } : { code: (e as { code?: string }).code, message: err(e) } }
    cases.push({ input: JSON.parse(JSON.stringify(input).replaceAll(top, "<top>")), out })
  }
  for (const p of paths) await attach({ path: p })
  for (const state of ["ready", "loading", "custom-one", "Bad", "nope", "a--b", "-a", "a-", "", "x".repeat(49), "ready\n"]) await attach({ state })
  for (const viewport of ["phone", "tablet", "desktop", "watch"]) await attach({ viewport, theme: "dark" })
  await attach({ theme: "blue" })
  for (const screen of ["screen:App/Ünïcode 😀 name", "screen:" + "a".repeat(80), "nope:x", "screen:screen:x", "screen:--__..//K\u212A\u017F"]) await attach({ screen })
  const chats = ["", "a", "..", ".", "x".repeat(100), "a/b\\c d", "😀".repeat(50), "Ünï-_.9", "\u0000"].map((c) => ({ c, out: previewChatDirName(c) }))
  const sniff = ["89504e470d0a1a0a", "89504e470d0a1a", "ffd8ff", "ffd8", "524946460000000057454250", "5249464600000000574542", "474946", ""].map((h) => ({ h, out: sniffImage(Buffer.from(h, "hex")) }))
  save("shots.json", { cases, chats, sniff, chat })
  rmSync(top, { recursive: true, force: true })
}

// ---- fidelity ----
async function fidelity(): Promise<void> {
  const boxCases: unknown[] = []
  const nodeIds = ["1:2", "3:4", "I1:2;3:4", "7", "3", "a", "constructor2", "5:5", "x y"]
  const num = (): unknown => (rnd() < 0.04 ? pick([null, "12", undefined, true]) : rnd() < 0.3 ? int(50) : Math.round(rnd() * 4000 - 500) / pick([1, 10, 8, 3]))
  const frame = (depth: number): Record<string, unknown> => ({
    ...(rnd() < 0.95 ? { id: rnd() < 0.05 ? 5 : pick(nodeIds) } : {}),
    ...(rnd() < 0.9 ? { absoluteBoundingBox: rnd() < 0.05 ? null : { x: num(), y: num(), width: num(), height: num() } } : {}),
    ...(rnd() < 0.1 ? { visible: pick([false, true, 0]) } : {}),
    ...(rnd() < 0.15 ? { relativeTransform: pick([[[1, 0, 0], [0, 1, 0]], [[0, -1, 0], [1, 0, 0]], [[1, 1e-7, 0], [0, 1, 0]], [], [[1]], [[1, 0], [0.5, 1]]]) } : {}),
    ...(depth < 3 && rnd() < 0.6 ? { children: Array.from({ length: int(5) }, () => frame(depth + 1)) } : {}),
  })
  let deep: Record<string, unknown> = { id: "deep", absoluteBoundingBox: { x: 1, y: 1, width: 1, height: 1 } }
  for (let i = 0; i < 205; i++) deep = { id: `d${i}`, absoluteBoundingBox: { x: i, y: 0, width: 1, height: 1 }, children: [deep] }
  for (let i = 0; i < 600; i++) {
    const f = i === 0 ? deep : frame(0)
    if (i % 7 !== 0 && !f.absoluteBoundingBox) f.absoluteBoundingBox = { x: 3, y: 4, width: 100, height: 100 }
    const figma = figmaBoxes(f as never)
    const gora: Record<string, { x: number; y: number; w: number; h: number }> = {}
    for (const [id, b] of Object.entries(figma)) if (rnd() < 0.85) { const d = (): number => (rnd() < 0.6 ? 0 : (rnd() - 0.5) * pick([2, 3, 20, 200])); gora[id] = { x: (Number(b.x) || 0) + d(), y: (Number(b.y) || 0) + d(), w: (Number(b.w) || 0) + d(), h: (Number(b.h) || 0) + d() } }
    const names = { "1:2": "one", a: "A" }
    boxCases.push({ frame: f, gora, names, figma: Object.entries(figma).map(([k, v]) => [k, v.x, v.y, v.w, v.h].map((x) => (typeof x === "number" && !Number.isFinite(x) ? String(x) : x))), diff: JSON.stringify(compareBoxes(gora, figma, names)) })
  }
  // whole runs on real pictures
  const pngs: string[] = []
  const walk = (d: string): void => { let names: string[] = []; try { names = readdirSync(d) } catch { return } for (const n of names) { const p = join(d, n); if (n === "node_modules" || n.startsWith(".git")) continue; const s = lstatSync(p); if (s.isDirectory()) walk(p); else if (s.isFile() && n.endsWith(".png") && s.size < 3e6 && s.size > 1000) pngs.push(p) } }
  walk("/src/src/main/lib/design/__tests__/golden"); walk("/data/sample-design")
  const usable = pngs.sort().filter((p) => { try { const r = decodePng(readFileSync(p)); return r.width * r.height < 3e6 } catch { return false } }).slice(0, 30)
  mkdirSync(join(OUT, "pics"), { recursive: true })
  usable.forEach((p, i) => { writeFileSync(join(OUT, "pics", `${i}.png`), readFileSync(p)); usable[i] = join(OUT, "pics", `${i}.png`) })
  console.log("pictures", usable.length, usable.reduce((a, p) => a + statSync(p).size, 0))
  const runs: unknown[] = []
  const mkBoard = (id: string, w: number, h: number) => ({ header: { id, name: `Frame ${id} "é"`, page: "p", x: 0, y: 0 }, nodes: [{ id, type: "FRAME", name: "root", w, h }, { id: "1:2", type: "RECTANGLE", name: "one", p: id }, { id: "3:4", type: "RECTANGLE", name: "two\u2028", p: id }] })
  for (let r = 0; r < 4; r++) {
    const n = r === 3 ? 27 : 6
    const items = Array.from({ length: n }, (_, i) => {
      const gora = usable[(r * 7 + i) % usable.length]!
      const kind = r === 3 && i > 3 ? "none" : pick(["same", "other", "none", "bad", "throw", "measure-throw", "node", "same", "other"])
      const figma = kind === "same" ? gora : kind === "other" || kind === "node" ? usable[(r * 3 + i * 5 + 1) % usable.length]! : null
      const id = `${r}:${i};x y/${"z".repeat(i === 2 ? 90 : 0)}`
      const boxes: Record<string, { x: number; y: number; w: number; h: number }> = { "1:2": { x: int(5), y: 0, w: 10, h: 10 }, "3:4": { x: 0, y: int(3) * 0.77, w: 10, h: 10 } }
      const node = kind === "node" || rnd() < 0.5 ? { absoluteBoundingBox: { x: 100, y: 100, width: 300, height: 300 }, children: [{ id: "1:2", absoluteBoundingBox: { x: 100, y: 100, width: 10, height: 10 } }, { id: "3:4", absoluteBoundingBox: { x: 101, y: 101.5, width: 10, height: 12 } }] } : rnd() < 0.2 ? { name: "empty" } : null
      return { id, w: int(900) + 0.5, h: int(900), kind, gora, figma, boxes, node }
    })
    const root = scratch()
    mkdirSync(join(root, ".gora/design/canvas/fidelity"), { recursive: true })
    writeFileSync(join(root, ".gora/design/canvas/fidelity/old.png"), "old")
    writeFileSync(join(root, ".gora/design/canvas/fidelity/keep me"), "x")
    const byId = new Map(items.map((i) => [i.id, i]))
    const progress: number[][] = []
    const report = await runFidelity({
      root, doc: { boards: [] } as never, boards: items.map((i) => mkBoard(i.id, i.w, i.h)) as never, source: "plugin", fontsMissing: r === 1 ? ["Inter"] : undefined, notes: r === 2 ? ["n1"] : undefined, limit: r === 1 ? 4 : undefined,
      reference: async (id) => { const i = byId.get(id)!; if (i.kind === "throw") throw new Error("no picture " + "😀".repeat(150)); return i.kind === "bad" ? new Uint8Array([1, 2, 3]) : i.figma ? readFileSync(i.figma) : null },
      figmaNode: (id) => byId.get(id)!.node ?? undefined,
      measure: async (b) => { const i = byId.get(b.header.id)!; if (i.kind === "measure-throw") throw new Error("measure failed"); return { png: readFileSync(i.gora), boxes: i.boxes, blocked: [], scriptRan: false } },
      progress: (a, b) => progress.push([a, b]),
    })
    const dir = join(root, ".gora/design/canvas/fidelity")
    const files = readdirSync(dir).sort()
    const text = readFileSync(join(dir, "report.json"), "utf8").replace(/"createdAt":"[^"]*"/, "\"createdAt\":\"<t>\"")
    const pixels = Object.fromEntries(files.filter((f) => /-(gora|figma|diff)\.png$/.test(f)).map((f) => { const d = decodePng(readFileSync(join(dir, f))); return [f, [d.width, d.height, sha(d.data)]] }))
    const thumbs = await Promise.all(["nothing-gora.png", "../report.json", "a-gora.png.png", `${thumbKey(items[0]!.id)}-gora.png`].map(async (name) => ({ name, has: (await readThumb(root, name)) !== null })))
    runs.push({ items, limit: r === 1 ? 4 : null, fontsMissing: r === 1 ? ["Inter"] : [], notes: r === 2 ? ["n1"] : [], files, report: text, pixels, progress, thumbs, read: !!(await readReport(root)), score: report.score })
    rmSync(root, { recursive: true, force: true })
  }
  save("fidelity.json", { boxCases, runs })
}

// ---- canvas-png ----
async function canvasPng(): Promise<void> {
  const source = readFileSync("/src/src/main/lib/design/canvas-png.ts", "utf8")
  const measure = /const MEASURE = `([^`]*)`/.exec(source)![1]!
  const pages = "/data/sample-design/canvas/pages"
  const cases: unknown[] = []
  if (existsSync(pages)) for (const d of readdirSync(pages).sort()) {
    for (const f of readdirSync(join(pages, d)).sort()) {
      if (cases.length >= 80) break
      const parsed = parseBoard(readFileSync(join(pages, d, f), "utf8"))
      if (!parsed.board) continue
      const extra = cases.length % 2 ? "@font-face{}" : ""
      const root = parsed.board.nodes[0]!
      let html: string
      try { html = boardDocumentHtml(parsed.board, { fontCss: canvasFontCss() + extra }) } catch { continue }
      cases.push({ file: `${d}/${f}`, extra, html: sha(html), width: Math.max(1, Math.round(root.w ?? 1)), height: Math.max(1, Math.round(root.h ?? 1)) })
    }
  }
  save("canvas-png.json", { measure, cases })
}

// ---- chat images ----
async function chatImages(): Promise<void> {
  const alphabet = ["A", "B", "Q", "z", "0", "9", "+", "/", "-", "_", "=", "=", " ", "\n", "!", ".", "é", "Ł", "😀", ",", "*"]
  const b64s: Array<{ s: string; out: string }> = []
  const add = (s: string): void => { b64s.push({ s, out: Buffer.from(s, "base64").toString("hex") }) }
  for (const s of ["", "A", "AA", "AAA", "AAAA", "QQ==", "QQ=", "QQ", "Q=Q=", "====", "AAAA=BBBB", "AA AA\nAA==", "data:image/png;base64,iVBOR", "QUJD\u0000REVG", "QUJDR", "QUJDRA", "ŁŁŁŁ", "😀😀😀😀"]) add(s)
  for (let i = 0; i < 4000; i++) add(Array.from({ length: int(24) }, () => (rnd() < 0.7 ? pick(alphabet.slice(0, 8)) : pick(alphabet))).join(""))
  const ext: unknown[] = []
  const payload = (n: number): string => Buffer.from(Array.from({ length: n }, () => int(256))).toString("base64")
  const pool = [payload(3000), payload(2000), payload(100), payload(1536), "!".repeat(3000), payload(5000) + "\n" + payload(10)]
  for (let i = 0; i < 80; i++) {
    const part = (): unknown => {
      if (rnd() < 0.2) return pick([{ type: "text", text: "hi" }, null, "s", { type: "data-image" }, { type: "data-image", data: [] }, { type: "data-image", data: { base64Data: 5, mediaType: "image/png" } }])
      const filename = pick([undefined, "a.png", "  b  ", "c", "d.toolongext", "e.x", "  ", "f".repeat(201), "g".repeat(198) + ".jpeg", "\u00a0h.JPG\ufeff", 7])
      return { type: "data-image", id: int(9), data: { url: "u", ...(rnd() < 0.15 ? { digest: "old", assetId: "old" } : {}), base64Data: pick(pool), mediaType: pick(["image/png", "IMAGE/JPEG", "image/svg+xml", "image/heic", "text/x", "", 3]), ...(filename === undefined ? {} : { filename }), z: 1 }, after: true }
    }
    const messages = Array.from({ length: int(4) }, () => (rnd() < 0.1 ? pick([null, 5, { parts: "x" }]) : { id: "m", parts: Array.from({ length: int(4) }, part), meta: { a: 1 } }))
    const assets: Array<{ id: string; sha256: string | null; size: number; deletedAt: number | null }> = []
    if (rnd() < 0.5) for (const p of pool.slice(0, 2)) { const b = Buffer.from(p, "base64"); assets.push({ id: `known-${assets.length}`, sha256: rnd() < 0.2 ? null : sha(b), size: b.length, deletedAt: rnd() < 0.3 ? 1 : null }) }
    const before = assets.map((a) => ({ ...a }))
    const created: unknown[] = []
    const failList = i % 17 === 0, failCreate = i % 13 === 0
    const minChars = i % 5 === 0 ? 0 : undefined
    const store = () => ({ list: () => { if (failList) throw new Error("x"); return assets }, createFromBufferSync: (x: { name: string; mime: string; data: Buffer }) => { if (failCreate && created.length === 0) { created.push("failed"); throw new Error("disk") } created.push({ name: x.name, mime: x.mime, sha: sha(x.data) }); return { id: `new-${created.length}` } } })
    const r = externalizeInlineImages(messages, "sub", { store: store as never, ...(minChars === undefined ? {} : { minChars }) })
    ext.push({ messages: JSON.stringify(messages), assets: before, failList, failCreate, minChars: minChars ?? null, out: JSON.stringify(r.messages), moved: r.moved, same: r.messages === messages, created })
  }
  const digests = [{ base64Data: "abc" }, { digest: "d" }, { base64Data: 1, digest: "e" }, {}, null, "x", { assetId: 5 }].map((d) => ({ d, out: storedImageDigest(d) }))
  save("chat-images.json", { base64: b64s, externalize: ext, digests, digestOfAbc: base64Digest("abc") })
}

async function main(): Promise<void> {
  await fontsCss()
  await mediaImport()
  await fonts()
  await shots()
  await fidelity()
  await canvasPng()
  await chatImages()
}
main().catch((e) => { console.error(e); process.exit(1) })
