/**
 * Event triggers as probes: each reads one cheap fact (the main branch's
 * commit, the preview runner's failure, a folder's file names), compares it
 * with what the automation saw last and says whether it is news. The first
 * reading is only the baseline: an automation never fires for what was already
 * there when it was created or resumed.
 *
 * The facts come from what Gora already has: git itself for the branch (the
 * desktop's GitWatcher is per window, on the Mac; the server asks git once a
 * minute and only for projects that have such an automation), the preview
 * runner's status, the file system inside the project or the server's approved
 * file roots. The readers are injected, so the logic runs in tests with fakes.
 */
import { execFile } from "node:child_process"
import { readdirSync, realpathSync } from "node:fs"
import { join, sep } from "node:path"
import { eq } from "drizzle-orm"
import { getDatabase } from "../db"
import { projects, type Automation } from "../db/schema"
import { approvedProjectRoots, filesRootPath } from "../project-roots"
import { fence } from "./fence"
import type { Probe, ProbeResult } from "./runner"

export interface ProbeReaders {
  projectPath: (projectId: string) => string | null
  /** The commit of the branch (the main branch when `branch` is null), or null when it cannot be read. */
  branchHead: (projectPath: string, branch: string | null) => Promise<{ branch: string; sha: string } | null>
  /** One line per commit in `from..to`, newest first, at most `limit`. */
  commitLines: (projectPath: string, from: string, to: string, limit: number) => Promise<string[]>
  /** The project's preview failure now, or null when it has none. */
  previewFailure: (projectId: string) => Promise<{ signature: string; code: string; message: string | null; logTail: string[] } | null | undefined>
  /** File names (not folders, not hidden) directly inside the folder, or null when it is not readable or not allowed. */
  folderFiles: (automation: Automation, folder: string) => string[] | null
}

/** Older states kept only this many names. */
const CUT_AT = 2000
const SHOWN = 20

export function createProbes(readers: ProbeReaders): Record<"commit" | "preview_error" | "file", Probe> {
  return {
    async commit(automation, trigger, previous): Promise<ProbeResult | null> {
      if (trigger.kind !== "commit" || !automation.projectId) return null
      const path = readers.projectPath(automation.projectId)
      if (!path) return null
      const head = await readers.branchHead(path, trigger.branch ?? null)
      if (!head) return null
      const before = (previous as { sha?: string } | null)?.sha ?? null
      const state = { sha: head.sha, branch: head.branch }
      if (!before || before === head.sha) return { state, fire: false }
      const lines = await readers.commitLines(path, before, head.sha, SHOWN).catch(() => [])
      // i18n-ignore: context for the model, not interface text
      const context = fence("commits", `New commits on ${head.branch} (${before.slice(0, 8)}..${head.sha.slice(0, 8)}).`, lines.join("\n") || head.sha)
      return { state, fire: true, context }
    },

    async preview_error(automation, trigger, previous): Promise<ProbeResult | null> {
      if (trigger.kind !== "preview_error" || !automation.projectId) return null
      const failure = await readers.previewFailure(automation.projectId)
      if (failure === undefined) return null
      const before = previous as { signature?: string } | null
      const state = { signature: failure?.signature ?? "" }
      // The first reading, a preview that works, or the same failure as last time: nothing new.
      if (!before || !failure || before.signature === failure.signature) return { state, fire: false }
      // i18n-ignore: context for the model, not interface text
      const context = fence("preview-log", `The project preview stopped with an error (${failure.code}).`, [failure.message ?? "", ...failure.logTail.slice(-30)].filter(Boolean).join("\n"))
      return { state, fire: true, context }
    },

    async file(automation, trigger, previous): Promise<ProbeResult | null> {
      if (trigger.kind !== "file") return null
      const names = readers.folderFiles(automation, trigger.folder)
      if (!names) return null
      // Every name is remembered: a cut list never sees the files that sort after it.
      const sorted = [...names].sort()
      const state = { names: sorted, ...(sorted.length >= CUT_AT ? { complete: true } : {}) }
      const seen = previous as { names?: string[]; complete?: boolean } | null
      const before = seen?.names
      if (!before) return { state, fire: false }
      const known = new Set(before)
      // A list saved when names were cut off says nothing about what sorts after its end: those are not news.
      const end = !seen?.complete && before.length === CUT_AT ? before[before.length - 1]! : null
      const added = sorted.filter((name) => !known.has(name) && (end === null || name < end))
      if (!added.length) return { state, fire: false }
      const shown = added.slice(0, SHOWN).map((name) => `${trigger.folder}/${name}`)
      // i18n-ignore: context for the model, not interface text
      const context = fence("new-files", `New files in the watched folder (${added.length}${added.length > SHOWN ? `, the first ${SHOWN} listed` : ""}).`, shown.join("\n"))
      return { state, fire: true, context }
    },
  }
}

// ── the real readers ──────────────────────────────────────────────────────

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", ["-C", cwd, ...args], { timeout: 5_000, maxBuffer: 256 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (error, stdout) => resolve(error ? null : stdout.trim()))
  })
}

const inside = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

/** The folder an automation may watch, as a real path: inside its project, or (Hub) inside the server's approved file roots. */
export function resolveWatchedFolder(automation: Pick<Automation, "projectId" | "targetKind">, folder: string, projectPath: string | null, roots: readonly string[]): string | null {
  try {
    if (automation.targetKind === "project") {
      if (!projectPath) return null
      const root = realpathSync(projectPath)
      const real = realpathSync(join(root, folder))
      return inside(root, real) ? real : null
    }
    const real = realpathSync(folder)
    return roots.some((root) => { try { return inside(realpathSync(root), real) } catch { return false } }) ? real : null
  } catch {
    return null
  }
}

export function realProbeReaders(): ProbeReaders {
  const projectPath = (projectId: string) => getDatabase().select({ path: projects.path }).from(projects).where(eq(projects.id, projectId)).get()?.path ?? null
  return {
    projectPath,
    async branchHead(path, branch) {
      for (const name of branch ? [branch] : ["main", "master"]) {
        const sha = await git(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`])
        if (sha) return { branch: name, sha }
      }
      if (branch) return null
      const [name, sha] = await Promise.all([git(path, ["symbolic-ref", "--quiet", "--short", "HEAD"]), git(path, ["rev-parse", "--verify", "--quiet", "HEAD"])])
      return name && sha ? { branch: name, sha } : null
    },
    async commitLines(path, from, to, limit) {
      const out = await git(path, ["log", `--max-count=${limit}`, "--format=%h %s", `${from}..${to}`])
      return out ? out.split("\n").map((line) => line.slice(0, 200)) : []
    },
    async previewFailure(projectId) {
      try {
        const { getPreviewRunner } = await import("../preview-runner")
        const status = await getPreviewRunner().status(projectId)
        if (!status.failure) return null
        return { signature: `${status.failure.code}:${status.startedAt ?? ""}`, code: status.failure.code, message: status.failure.message ?? null, logTail: status.logTail }
      } catch {
        return undefined
      }
    },
    folderFiles(automation, folder) {
      let roots: string[] = []
      try { roots = [...approvedProjectRoots(), filesRootPath()] } catch { roots = [] }
      const real = resolveWatchedFolder(automation, folder, automation.projectId ? projectPath(automation.projectId) : null, roots)
      if (!real) return null
      try {
        return readdirSync(real, { withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.startsWith(".")).map((entry) => entry.name)
      } catch {
        return null
      }
    },
  }
}
