/**
 * Writing a generation to a project: generated files are rewritten, agent-owned files are written once, and a generated file that
 * someone edited by hand since the last run is NOT overwritten (the conflict is reported, spec section 4: show, do not resolve silently).
 */
import { mkdir, readFile, stat, writeFile } from "node:fs/promises"
import { dirname, join, resolve, sep } from "node:path"
import { sha256Hex } from "../../../../shared/design"
import { MANIFEST_PATH, type CodegenManifest, type GenerateResult } from "./generate"

export interface WriteReport { written: string[]; kept: string[]; conflicts: string[] }

const hashOf = (c: string | Uint8Array): string => sha256Hex(typeof c === "string" ? c : Buffer.from(c).toString("latin1"))
const exists = (p: string): Promise<boolean> => stat(p).then(() => true, () => false)

export async function readManifest(root: string): Promise<CodegenManifest | null> {
  try { return JSON.parse(await readFile(join(root, MANIFEST_PATH), "utf8")) as CodegenManifest } catch { return null }
}

export async function writeGenerated(root: string, result: GenerateResult, options: { force?: boolean } = {}): Promise<WriteReport> {
  const report: WriteReport = { written: [], kept: [], conflicts: [] }
  const previous = await readManifest(root)
  const before = new Map((previous?.files ?? []).map((f) => [f.path, f.sha256]))
  const base = resolve(root)
  for (const f of result.files) {
    const target = resolve(base, f.path)
    if (target !== base && !target.startsWith(base + sep)) throw new Error(`path outside the project: ${f.path}`)
    const rel = f.path.replace(/\\/g, "/")
    if (f.kind !== "manifest" && !options.force && !rel.startsWith("src/") && !rel.startsWith("public/")) { report.conflicts.push(f.path); continue }
    const present = await exists(target)
    if (f.owner === "agent" && present) { report.kept.push(f.path); continue }
    if (f.owner === "generated" && present && f.kind !== "manifest" && !options.force) {
      // read the way the new content is given: a text file hashed as bytes never matches once it holds a non-ASCII letter
      const onDisk = hashOf(typeof f.content === "string" ? await readFile(target, "utf8") : await readFile(target))
      const known = before.get(f.path)
      // known: edited since the last run; unknown: a file the project already had that generation never wrote (do not take it over)
      if (onDisk !== hashOf(f.content) && (known === undefined || onDisk !== known)) { report.conflicts.push(f.path); continue }
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, f.content)
    report.written.push(f.path)
  }
  return report
}
