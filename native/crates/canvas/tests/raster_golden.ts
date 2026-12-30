// Golden dump for tests/raster_parity.rs: PNG decode/encode, thumbnails and the picture diff of the TypeScript.
// Run: ts.sh crates/canvas/tests/raster_golden.ts   (writes /golden/canvas-render/raster.jsonl)
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { deflateSync, inflateSync } from "node:zlib"
import { decodePng, encodePng, diffRasters, thumbnail, type Raster } from "/src/src/main/lib/design/png-raster"

const OUT = "/golden/canvas-render"
fs.mkdirSync(OUT, { recursive: true })
const fd = fs.openSync(`${OUT}/raster.jsonl`, "w")
const emit = (o: unknown) => fs.writeSync(fd, JSON.stringify(o) + "\n")
const sha = (b: Uint8Array) => createHash("sha1").update(b).digest("hex")
// a written file: the bytes around the compressed stream, and what the stream holds
const written = (b: Buffer) => { const len = b.readUInt32BE(33); return { head: sha(b.subarray(0, 33)), rows: sha(inflateSync(b.subarray(41, 41 + len))), tail: sha(b.subarray(45 + len)), bytes: sha(b), size: b.length } }
let seed = 77
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
const int = (n: number) => Math.floor(rnd() * n)
const pick = <T>(a: readonly T[]): T => a[int(a.length)]!
const counts: Record<string, number> = {}

type Src = { b64: string } | { file: string }
const bytes = (s: Src) => ("b64" in s ? Buffer.from(s.b64, "base64") : fs.readFileSync(s.file))

function decodeCase(src: Src): Raster | null {
  let r: Raster
  try { r = decodePng(bytes(src)) } catch (e) { emit({ k: "decode", src, error: (e as Error).message }); counts.refused = (counts.refused ?? 0) + 1; return null }
  const t = (max: number) => { const x = thumbnail(r, max); return [x.width, x.height, sha(x.data)] }
  emit({ k: "decode", src, w: r.width, h: r.height, sha: sha(r.data), encoded: written(encodePng(r)), thumbs: [320, 50, 7, 1].map((max) => [max, ...t(max)]) })
  counts.decoded = (counts.decoded ?? 0) + 1
  return r
}
function diffCase(a: Src, b: Src, threshold?: number) {
  const d = diffRasters(decodePng(bytes(a)), decodePng(bytes(b)), threshold)
  emit({ k: "diff", a, b, threshold: threshold ?? null, match: d.match, sizeMismatch: d.sizeMismatch, width: d.width, height: d.height, sha: sha(d.diff.data) })
  counts.diff = (counts.diff ?? 0) + 1
}

// ---- real pictures ----
const b64 = (b: Buffer): Src => ({ b64: b.toString("base64") })
const goldenDir = "/src/src/main/lib/design/__tests__/golden"
const golden = fs.readdirSync(goldenDir).filter((f) => f.endsWith(".png")).sort().map((f) => b64(fs.readFileSync(`${goldenDir}/${f}`)))
golden.forEach(decodeCase)
for (let i = 0; i < golden.length; i++) for (let j = 0; j < golden.length; j++) diffCase(golden[i]!, golden[j]!)

const found: string[] = []
const walk = (dir: string, depth: number) => {
  if (depth > 6 || found.length >= 150) return
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "target" || found.length >= 150) continue
    const p = `${dir}/${e.name}`
    if (e.isDirectory()) walk(p, depth + 1)
    else if (e.isFile() && e.name.toLowerCase().endsWith(".png")) { try { if (fs.statSync(p).size < 6_000_000) found.push(p) } catch {} }
  }
}
walk("/data/sample-code", 0)
const real: { src: Src; r: Raster }[] = []
for (const file of found) { const r = decodeCase({ file }); if (r) real.push({ src: { file }, r }) }
for (let i = 0; i + 1 < real.length && i < 60; i += 2) if (real[i]!.r.width * real[i]!.r.height < 4_000_000 && real[i + 1]!.r.width * real[i + 1]!.r.height < 4_000_000) diffCase(real[i]!.src, real[i + 1]!.src, pick([undefined, 0, 0.02, 0.5]))

// ---- made pictures: every colour type and filter, and broken files ----
const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (t: string, d: Buffer, len = d.length) => { const h = Buffer.alloc(4); h.writeUInt32BE(len >>> 0); const td = Buffer.concat([Buffer.from(t, "latin1"), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([h, td, c]) }
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const ihdr = (w: number, h: number, depth: number, color: number, lace = 0) => { const b = Buffer.alloc(13); b.writeUInt32BE(w >>> 0, 0); b.writeUInt32BE(h >>> 0, 4); b[8] = depth; b[9] = color; b[12] = lace; return b }
const bytesOf = (n: number, smooth: boolean) => { const b = Buffer.alloc(n); let v = 0; for (let i = 0; i < n; i++) b[i] = smooth ? (v = (v + int(5) - 2) & 255) : int(256); return b }
const png = (...parts: Buffer[]) => Buffer.concat([SIG, ...parts])

const small: Src[] = []
for (let n = 0; n < 500; n++) {
  const color = pick([0, 2, 3, 4, 6])
  const bpp = color === 6 ? 4 : color === 2 ? 3 : color === 4 ? 2 : 1
  const w = 1 + int(n % 25 === 0 ? 700 : 24), h = 1 + int(n % 25 === 0 ? 500 : 24)
  const raw = bytesOf((w * bpp + 1) * h, rnd() < 0.5)
  for (let y = 0; y < h; y++) raw[y * (w * bpp + 1)] = rnd() < 0.05 ? int(256) : int(5)
  const short = n % 7 === 0 ? raw.subarray(0, int(raw.length + 1)) : raw
  let z = deflateSync(short, { level: int(10) })
  const broken = n % 11
  if (broken === 1) z = z.subarray(0, int(z.length))
  if (broken === 2) { z = Buffer.from(z); for (let k = 1 + int(4); k > 0; k--) z[int(z.length)] = int(256) }
  if (broken === 3) z = Buffer.concat([z, bytesOf(1 + int(20), false)])
  if (broken === 4 && n % 22 === 4) z = deflateSync(short, { dictionary: Buffer.from("dictionary") })
  if (broken === 5) z = deflateSync(Buffer.concat([raw, bytesOf(1 + int(100), false)]))
  const parts = [chunk("IHDR", ihdr(w, h, 8, color))]
  if (color === 3 || rnd() < 0.05) parts.push(chunk("PLTE", bytesOf(int(257) * 3 + (rnd() < 0.1 ? 1 : 0), false)))
  if (rnd() < 0.4) parts.push(chunk("tRNS", bytesOf(int(256), false)))
  for (let at = 0; at < z.length; ) { const step = 1 + int(rnd() < 0.5 ? z.length : 40); parts.push(chunk("IDAT", z.subarray(at, at + step))); at += step }
  parts.push(chunk("IEND", Buffer.alloc(0)))
  const src = b64(png(...parts))
  if (decodeCase(src) && small.length < 80) small.push(src)
}
for (let i = 0; i + 1 < small.length; i += 2) diffCase(small[i]!, small[i + 1]!, pick([undefined, 0, 0.05, 0.3, 1]))

const ok = deflateSync(Buffer.alloc(9 * 2))
const hostile = [
  Buffer.from("GIF89a, not a png at all, but long enough to pass the length"),
  SIG,
  png(chunk("IHDR", ihdr(2, 2, 16, 6)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(2, 2, 8, 5)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6, 1)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(0, 2, 8, 6)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(100000, 100000, 8, 6)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(0xffffffff, 0xffffffff, 8, 6)), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6).subarray(0, 12)), chunk("IDAT", ok), chunk("tEXt", Buffer.alloc(20))),
  png(chunk("IHDR", ihdr(2, 2, 8, 6).subarray(0, 6)), chunk("IDAT", ok), chunk("tEXt", Buffer.alloc(20))),
  png(chunk("IHDR", ihdr(2, 2, 8, 6).subarray(0, 2)), chunk("IDAT", ok), chunk("tEXt", Buffer.alloc(20))),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("IEND", Buffer.alloc(0)), Buffer.alloc(8)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("IDAT", ok, 0xffffffff)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6), 0xfffffff0), chunk("IDAT", ok)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("\xc9DAT", ok)),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("IDAT", deflateSync(Buffer.alloc(50 * 1024 * 1024)))),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("IDAT", Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))),
  png(chunk("IHDR", ihdr(2, 2, 8, 6)), chunk("IDAT", Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]))),
]
hostile.forEach((h) => decodeCase(b64(h)))
fs.closeSync(fd)
console.log(JSON.stringify(counts), "files under /data/sample-code:", found.length, "bytes", fs.statSync(`${OUT}/raster.jsonl`).size)
