// Golden dumps of the PNG helpers from the ORIGINAL code.
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { deflateSync } from "node:zlib"
import { decodePngBitmap } from "/src/src/main/lib/preview-results/png-bitmap"
import { cropPngRows, pngSize, screenWindow } from "/src/src/main/lib/preview-results/crop"
import { diffRegions, type Bitmap } from "/src/src/main/lib/preview-host/shot-diff"

const sha = (d: Uint8Array) => createHash("sha256").update(d).digest("hex")
const decoded = (b: Bitmap | null) => b && [b.width, b.height, sha(b.data)]
const cropCases = (h: number): [number, number][] => [[0, 100], [Math.floor(h / 3) + 0.5, h / 2], [-5.5, 10.5], [h - 1, 500], [h + 50, 0]]
const crop = (png: Buffer, top: number, height: number) => { const out = cropPngRows(png, top, height); return { top, height, bytes: out && sha(out), pixels: out && decoded(decodePngBitmap(out)) } }

const seeded = (s: number) => () => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) & 0xff }
const chunk = (type: string, data: Buffer) => { const head = Buffer.alloc(8); head.writeUInt32BE(data.length, 0); head.write(type, 4, "latin1"); return Buffer.concat([head, data, Buffer.alloc(4)]) }
const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
function make(o: { w: number; h: number; type: number; filters?: number[]; depth?: number; interlace?: number; plte?: number; trns?: number; short?: number; extra?: number; split?: boolean; noend?: boolean; corrupt?: boolean; truncate?: number; typeHigh?: boolean; seed: number }) {
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[o.type] ?? 1
  const next = seeded(o.seed)
  const stride = Math.min(o.w, 4096) * channels
  const rows: number[] = []
  for (let y = 0; y < Math.min(o.h, 4096); y++) {
    rows.push(o.filters ? o.filters[y % o.filters.length]! : y % 5)
    for (let i = 0; i < stride; i++) rows.push(next())
  }
  const raw = Buffer.from(rows.slice(0, rows.length - (o.short ?? 0)).concat(Array(o.extra ?? 0).fill(7)))
  let z = deflateSync(raw)
  if (o.corrupt) { z = Buffer.from(z); z[z.length >> 1]! ^= 0x55; z[0] = 0x11 }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(o.w, 0); ihdr.writeUInt32BE(o.h, 4); ihdr[8] = o.depth ?? 8; ihdr[9] = o.type; ihdr[12] = o.interlace ?? 0
  const parts = [SIG, chunk("IHDR", ihdr)]
  if (o.plte !== undefined) parts.push(chunk("PLTE", Buffer.from(Array.from({ length: o.plte }, () => next()))))
  if (o.trns !== undefined) parts.push(chunk("tRNS", Buffer.from(Array.from({ length: o.trns }, () => next()))))
  const data = o.typeHigh ? "\u00c9DAT" : "IDAT"
  if (o.split) parts.push(chunk(data, z.subarray(0, 7)), chunk("tEXt", Buffer.from("x")), chunk(data, z.subarray(7)))
  else parts.push(chunk(data, z))
  if (!o.noend) parts.push(chunk("IEND", Buffer.alloc(0)))
  const png = Buffer.concat(parts)
  return o.truncate ? png.subarray(0, png.length - o.truncate) : png
}

function synthetic() {
  const specs: Parameters<typeof make>[0][] = []
  let seed = 1
  for (const type of [0, 2, 3, 4, 6]) {
    for (const [w, h] of [[1, 1], [7, 11], [33, 9], [64, 64]]) specs.push({ w: w!, h: h!, type, plte: type === 3 ? 90 : undefined, trns: type === 3 ? 10 : undefined, seed: seed++ })
    for (const f of [0, 1, 2, 3, 4]) specs.push({ w: 5, h: 4, type, filters: [f], plte: type === 3 ? 768 : undefined, seed: seed++ })
  }
  const base = { w: 9, h: 9, type: 2 }
  specs.push({ ...base, filters: [0, 5], seed: 90 }, { ...base, depth: 16, seed: 91 }, { ...base, interlace: 1, seed: 92 }, { ...base, type: 3, seed: 93 }, { ...base, type: 3, plte: 7, seed: 94 },
    { ...base, short: 1, seed: 95 }, { ...base, short: 40, seed: 96 }, { ...base, extra: 200, seed: 97 }, { ...base, split: true, seed: 98 }, { ...base, noend: true, seed: 99 },
    { ...base, corrupt: true, seed: 100 }, { ...base, truncate: 20, seed: 101 }, { ...base, truncate: 1, seed: 102 }, { ...base, w: 0, seed: 103 }, { ...base, h: 0, seed: 104 }, { ...base, typeHigh: true, seed: 105 },
    { ...base, type: 5, seed: 106 }, { w: 100000, h: 100000, type: 2, short: 0, seed: 107, filters: [0] }, { w: 3, h: 3, type: 2, filters: [9], short: 7, seed: 108 })
  specs[specs.length - 2] = { w: 20000, h: 2001, type: 6, filters: [0], short: 1e9, seed: 107 }
  return specs.map((spec) => {
    const png = make(spec)
    const h = pngSize(png)?.h ?? 0
    return { spec, png: png.toString("base64"), size: pngSize(png), bitmap: decoded(decodePngBitmap(png)), crops: cropCases(Math.min(h, 5000)).map(([t, n]) => crop(png, t, n)) }
  })
}

const files: string[] = []
const walk = (p: string) => { for (const e of fs.readdirSync(p, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const c = join(p, e.name); if (e.isDirectory()) walk(c); else if (e.isFile() && /\.png$/i.test(e.name)) files.push(c) } }
walk("/data/sample-design")
const real: unknown[] = [], pairs: unknown[] = []
let previous: { path: string; bitmap: Bitmap } | null = null
const started = Date.now()
let done = 0
for (const path of files) {
  // Enough for one run; the rest are counted, not hidden.
  if (Date.now() - started > 240_000) break
  const png = fs.readFileSync(path)
  const bitmap = decodePngBitmap(png)
  const entry: Record<string, unknown> = { path, size: pngSize(png), bitmap: decoded(bitmap) }
  if (done % 12 === 0 && bitmap) entry.crops = cropCases(bitmap.height).map(([t, n]) => crop(png, t, n))
  real.push(entry)
  if (bitmap && previous && done % 3 === 0) {
    const regions = diffRegions(previous.bitmap, bitmap)
    pairs.push({ before: previous.path, after: path, regions, window: screenWindow({ w: bitmap.width, h: bitmap.height }, regions.after) })
  }
  if (bitmap) previous = { path, bitmap }
  done++
}
// The same page with a few edited places: the case the outlines are for.
const edits: unknown[] = []
const sample = files.filter((_, i) => i % 97 === 0)
let n = 0
for (const path of sample) {
  const b = decodePngBitmap(fs.readFileSync(path))
  if (!b || b.width < 20 || b.height < 20) continue
  const next = seeded(++n)
  const blocks = Array.from({ length: 1 + (next() % 9) }, () => ({ x: (next() * 7) % b.width, y: ((next() << 8) + next()) % b.height, w: 1 + (next() % 60), h: 1 + (next() % 40) }))
  const data = new Uint8Array(b.data)
  for (const k of blocks) for (let y = k.y; y < Math.min(b.height, k.y + k.h); y++) for (let x = k.x; x < Math.min(b.width, k.x + k.w); x++) data[(y * b.width + x) * 4] ^= 0x80
  const after: Bitmap = { width: b.width, height: b.height, data }
  const regions = diffRegions(b, after)
  edits.push({ path, blocks, regions, window: screenWindow({ w: b.width, h: b.height }, regions.after) })
}
fs.mkdirSync("/golden/files", { recursive: true })
fs.writeFileSync("/golden/files/png.json", JSON.stringify({ total: files.length, synthetic: synthetic(), real, pairs, edits }))
console.log("png files", files.length, "decoded", real.length, "pairs", pairs.length, "edits", edits.length)
