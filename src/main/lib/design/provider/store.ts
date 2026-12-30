/**
 * The generations of a design plugin, in the project: `.gora/design/refs/<genId>/{meta.json, <i>/index.html, <i>/shot.png, <i>/thumb.png}`.
 * A sibling of `canvas/` (design/store.ts leaves `refs` alone). The remote ids stay in meta.json: the next brief names them as
 * `reference_ids`, so a screen is built on the one before. Reads refuse a symbolic link on the way; writes are atomic.
 */
import { randomBytes } from "node:crypto"
import { readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { DesignStoreError, plainEntry, realRootOf, withDesignLock, writeDesignAtomic } from "../store"
import { readDesignFile } from "./settings"
import type { GenMeta } from "./types"

export const GEN_ID = /^g[a-z0-9]{8,24}$/
const META_MAX = 64 * 1024
const HTML_MAX = 8 * 1024 * 1024
const IMAGE_MAX = 8 * 1024 * 1024

export const newGenId = (now = Date.now()): string => `g${now.toString(36)}${randomBytes(3).toString("hex")}`

export function assertGenId(genId: string): string {
  if (!GEN_ID.test(genId)) throw new DesignStoreError("UNSAFE", "not a generation id")
  return genId
}

const dirIndex = (index: number): string => {
  if (!Number.isInteger(index) || index < 0 || index > 3) throw new DesignStoreError("UNSAFE", "not a direction")
  return String(index)
}

/** `writeDesignAtomic` in the line of the design writers, which `gora-core` joins when it writes the folder too. */
const writeRef = (root: string, path: string, data: string | Uint8Array, maxBytes: number): Promise<void> => withDesignLock(root, () => writeDesignAtomic(root, path, data, maxBytes))

export async function writeMeta(root: string, genId: string, meta: GenMeta): Promise<void> {
  await writeRef(root, `refs/${assertGenId(genId)}/meta.json`, `${JSON.stringify(meta, null, 2)}\n`, META_MAX)
}

export async function readMeta(root: string, genId: string): Promise<GenMeta | null> {
  try {
    const bytes = await readDesignFile(root, `refs/${assertGenId(genId)}/meta.json`, META_MAX)
    if (!bytes) return null
    const meta = JSON.parse(bytes.toString("utf8")) as GenMeta
    return meta && typeof meta === "object" && Array.isArray(meta.directions) ? meta : null
  } catch { return null }
}

/** Updates one generation's meta under the design lock (read, change, write). */
export async function updateMeta(root: string, genId: string, change: (meta: GenMeta) => void): Promise<GenMeta | null> {
  return withDesignLock(root, async () => {
    const meta = await readMeta(root, genId)
    if (!meta) return null
    change(meta)
    await writeMeta(root, genId, meta)
    return meta
  })
}

export async function listGens(root: string): Promise<Array<{ genId: string; meta: GenMeta }>> {
  let real: string
  try { real = await realRootOf(root) } catch { return [] }
  let dir = real
  try {
    for (const part of [".gora", "design", "refs"]) { dir = join(dir, part); const entry = await plainEntry(dir); if (!entry || !entry.isDir) return [] }
  } catch { return [] }
  const out: Array<{ genId: string; meta: GenMeta }> = []
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!GEN_ID.test(name)) continue
    const meta = await readMeta(root, name)
    if (meta) out.push({ genId: name, meta })
  }
  return out.sort((a, b) => b.meta.createdAt - a.meta.createdAt)
}

export const writeHtml = async (root: string, genId: string, index: number, html: string): Promise<void> => writeRef(root, `refs/${assertGenId(genId)}/${dirIndex(index)}/index.html`, html, HTML_MAX)
export const writeShot = async (root: string, genId: string, index: number, name: "shot" | "thumb", png: Uint8Array): Promise<void> => writeRef(root, `refs/${assertGenId(genId)}/${dirIndex(index)}/${name}.png`, png, IMAGE_MAX)
export const readHtml = async (root: string, genId: string, index: number): Promise<string | null> => (await readDesignFile(root, `refs/${assertGenId(genId)}/${dirIndex(index)}/index.html`, HTML_MAX))?.toString("utf8") ?? null
export const readShot = async (root: string, genId: string, index: number, name: "shot" | "thumb"): Promise<Buffer | null> => readDesignFile(root, `refs/${assertGenId(genId)}/${dirIndex(index)}/${name}.png`, IMAGE_MAX)

export async function deleteGen(root: string, genId: string): Promise<void> {
  assertGenId(genId)
  await withDesignLock(root, async () => {
    const real = await realRootOf(root)
    let dir = real
    for (const part of [".gora", "design", "refs"]) { dir = join(dir, part); const entry = await plainEntry(dir); if (!entry) return; if (!entry.isDir) throw new DesignStoreError("UNSAFE", "not a folder") }
    await rm(join(dir, genId), { recursive: true, force: true })
  })
}
