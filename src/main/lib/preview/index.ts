/**
 * The process's preview port registry: the server's `/preview/<port>` proxy and
 * the `preview.*` procedures share one instance, so a port the owner adds is
 * open to the proxy at once. Project folders and chat worktrees come from the
 * profile database; the hand-added ports live in the key/value store
 * (`preview.manualPorts`), so they are in the backup and need no migration.
 */
import { isNotNull } from "drizzle-orm"
import { chats, getDatabase, projects } from "../db"
import { getJson, setJson } from "../db/kv"
import { readPublishedPorts } from "./docker-ports"
import { scanListeningPorts } from "./port-scan"
import { getPreviewRunner } from "../preview-runner"
import { PreviewPorts, agentDockerPreviewFromEnv, reservedPortsFromEnv, type PreviewPortsDeps, type PreviewProjectRoot } from "./preview-ports"

export { PreviewPorts, PreviewPortLimitError, PreviewPortReservedError, RESERVED_PREVIEW_PORTS, agentDockerPreviewFromEnv } from "./preview-ports"
export type { AgentDockerPreview, DetectedPort, PreviewPortDecision, PreviewPortEntry } from "./preview-ports"

const MANUAL_PORTS_KEY = "preview.manualPorts"

/** Project folders plus every chat worktree, from the open profile database. */
export function projectRootsFromDatabase(): PreviewProjectRoot[] {
  const db = getDatabase()
  const folders = db.select({ projectId: projects.id, path: projects.path }).from(projects).all()
  const worktrees = db
    .select({ projectId: chats.projectId, path: chats.worktreePath, chatId: chats.id, chatName: chats.name, createdAt: chats.createdAt })
    .from(chats)
    .where(isNotNull(chats.worktreePath))
    .all()
  return [
    ...folders,
    ...worktrees.flatMap((row) =>
      typeof row.path === "string" && row.path.length > 0
        ? [{ projectId: row.projectId, path: row.path, chatId: row.chatId, chatName: row.chatName, createdAt: row.createdAt instanceof Date ? row.createdAt.getTime() : Number(row.createdAt ?? 0) }]
        : [],
    ),
  ]
}

let instance: PreviewPorts | null = null

/** Install the registry (the server passes its listen port as reserved); tests pass fakes. */
export function configurePreviewPorts(overrides: Partial<PreviewPortsDeps> = {}): PreviewPorts {
  instance = new PreviewPorts({
    scan: () => scanListeningPorts(),
    roots: projectRootsFromDatabase,
    manual: {
      read: () => getJson<Record<string, number[]>>(MANUAL_PORTS_KEY) ?? {},
      write: (value) => setJson(MANUAL_PORTS_KEY, value),
    },
    selfPid: process.pid,
    trustedPids: () => getPreviewRunner().rootPids(),
    reservedPorts: reservedPortsFromEnv(process.env.GORA_PREVIEW_RESERVED_PORTS),
    agentDocker: agentDockerPreviewFromEnv(process.env),
    published: () => readPublishedPorts(),
    ...overrides,
  })
  return instance
}

export function getPreviewPorts(): PreviewPorts {
  return instance ?? configurePreviewPorts()
}

export function resetPreviewPortsForTests(): void {
  instance = null
}
