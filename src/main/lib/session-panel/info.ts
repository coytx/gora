/**
 * The «Среда» half of the session panel: what a chat's agent starts from, read from disk. The instruction files of the
 * working folder (CLAUDE.md, AGENTS.md), the user's own CLAUDE.md, and the memory files the Claude engine keeps in the
 * chat's isolated config dir (`projects/<slug>/memory/*.md`). Pure over a folder: no database, no runtime.
 */
import { promises as fs } from "node:fs"
import path from "node:path"

export interface SessionPanelFile {
  /** Label shown in the panel: "CLAUDE.md", "memory/notes.md" */
  name: string
  path: string
  bytes: number
  /** "project" (in the working folder), "user" (~/.claude/CLAUDE.md) or "memory" (agent memory) */
  scope: "project" | "user" | "memory"
}

export interface SessionPanelEnv {
  instructions: SessionPanelFile[]
  memory: SessionPanelFile[]
  /** Where «Добавить» would create CLAUDE.md; null when the chat has no folder */
  addPath: string | null
}

/** What `sessionPanel.get` answers: the environment of a chat. */
export interface SessionPanelData extends SessionPanelEnv {
  runsOn: "server" | "local"
  hub: boolean
  kind: string
  project: { id: string; name: string; path: string | null } | null
  folder: string | null
  branch: string | null
}

export const INSTRUCTION_FILE_NAMES = ["CLAUDE.md", "AGENTS.md"] as const
const MEMORY_FILE_LIMIT = 60
const MEMORY_DIR_LIMIT = 20

async function statFile(file: string): Promise<number | null> {
  try {
    const stats = await fs.stat(file)
    return stats.isFile() ? stats.size : null
  } catch {
    return null
  }
}

/** The memory files of the Claude engine under a config dir: `projects/<slug>/memory/*.md`, newest folders first. */
export async function readMemoryFiles(configDir: string | null): Promise<SessionPanelFile[]> {
  if (!configDir) return []
  const root = path.join(configDir, "projects")
  let slugs: string[]
  try {
    slugs = (await fs.readdir(root)).slice(0, MEMORY_DIR_LIMIT)
  } catch {
    return []
  }
  const out: SessionPanelFile[] = []
  for (const slug of slugs) {
    const dir = path.join(root, slug, "memory")
    let names: string[]
    try {
      names = (await fs.readdir(dir)).filter((name) => name.toLowerCase().endsWith(".md")).sort()
    } catch {
      continue
    }
    for (const name of names) {
      const file = path.join(dir, name)
      const bytes = await statFile(file)
      if (bytes === null) continue
      out.push({ name: `memory/${name}`, path: file, bytes, scope: "memory" })
      if (out.length >= MEMORY_FILE_LIMIT) return out
    }
  }
  return out
}

export async function collectSessionEnv(input: {
  /** The folder the agent works in (the chat's own copy, else the project folder) */
  workdir: string | null
  /** The user's `~/.claude/CLAUDE.md`, when it should count */
  userClaudeMd?: string | null
  /** The chat's isolated Claude config dir */
  configDir?: string | null
}): Promise<SessionPanelEnv> {
  const instructions: SessionPanelFile[] = []
  if (input.workdir) {
    for (const name of INSTRUCTION_FILE_NAMES) {
      const file = path.join(input.workdir, name)
      const bytes = await statFile(file)
      if (bytes !== null) instructions.push({ name, path: file, bytes, scope: "project" })
    }
  }
  if (input.userClaudeMd) {
    const bytes = await statFile(input.userClaudeMd)
    if (bytes !== null) instructions.push({ name: "~/.claude/CLAUDE.md", path: input.userClaudeMd, bytes, scope: "user" })
  }
  const memory = await readMemoryFiles(input.configDir ?? null)
  const addPath = input.workdir ? path.join(input.workdir, "CLAUDE.md") : null
  return { instructions, memory, addPath }
}

/** Creates a starter CLAUDE.md in the folder; false when one of the instruction files is already there. */
export async function createInstructionFile(workdir: string, projectName: string): Promise<{ created: boolean; path: string }> {
  const target = path.join(workdir, "CLAUDE.md")
  for (const name of INSTRUCTION_FILE_NAMES) {
    if ((await statFile(path.join(workdir, name))) !== null) return { created: false, path: path.join(workdir, name) }
  }
  const title = projectName.replace(/[\r\n#]+/g, " ").trim() || path.basename(workdir)
  await fs.writeFile(target, `# ${title}\n\n`, { flag: "wx" })
  return { created: true, path: target }
}
