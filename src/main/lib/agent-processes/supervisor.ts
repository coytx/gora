/**
 * The janitor for processes agents start (dev servers, watchers, test runs, shells of finished commands).
 *
 * Why: an agent's Bash tool starts these under its own engine and Gora never sees the spawn; when the chat ends nothing
 * stops them. In the 2026-11-28 incident sixteen `next dev` servers (45-82 threads each) of finished chats ate 1774 of the
 * container's 2048 pids and nothing could fork any more. So Gora does not trust spawn sites: it reads the process table
 * (procfs), finds what lives in an agent's folder and attributes it by working directory (and command line) to a chat
 * and a project, whatever its parent is (processes re-parented to the container's init included).
 *
 * Policy (all decided here, pure over injected inputs, so the tests drive a fake process tree):
 *  - ownership: a process group is attributed to the chat whose worktree holds its cwd (or its command's paths), else
 *    to the project holding the folder, else it is an orphan under an agent root;
 *  - a group of an ACTIVE chat (a run, an open task, a background wait) is never touched, by any rule;
 *  - dev servers of a chat quiet for `idleMinutes` are stopped; so are those of an archived or deleted chat at once;
 *  - short-lived leftovers (not servers) of a chat without a run go after a short grace;
 *  - a project may keep `capPerProject` dev servers: above it the oldest idle ones go (an active one is never evicted:
 *    the cap then only answers the agent with a hint);
 *  - the watchdog reads the container's pids.current/pids.max: above `watchdogShare` it evicts idle agent processes,
 *    oldest first, until the estimate is back under the target; it tells the owner (an event for the status bar);
 *  - a worktree or project with a `.gora/keep-running` file is left alone (a test stack other work depends on);
 *  - services (databases, proxies, their workers) and engines are listed and never stopped by the janitor; the preview runner's own
 *    previews keep their own idle logic.
 * Signals go to the process GROUP (negative pgid), TERM first, KILL for what is left after the grace. A group is
 * re-read right before the signal (same leader, same start time) so a reused pid is never hit.
 */
import { existsSync } from "node:fs"
import { classifyGroup, redactCommand, type ProcessKind } from "./classify"
import { readListeningPorts, readPidBudget, readProcessTable, type PidBudget, type ProcInfo } from "./proc"

export interface AgentProcessSettings {
  /** Minutes a chat may be quiet before its dev servers are stopped; 0 = never. */
  idleMinutes: number
  /** Dev servers one project may keep at once. */
  capPerProject: number
  /** Stop the short-lived leftovers of a chat without a run. */
  cleanShortLived: boolean
}

export const DEFAULT_AGENT_PROCESS_SETTINGS: AgentProcessSettings = { idleMinutes: 30, capPerProject: 4, cleanShortLived: true }
/** A background job that is not a server (a render, a crawl, a long build) gets this long after its chat went quiet; the pid watchdog ignores it. */
export const SHORT_LIVED_GRACE_MS = 10 * 60_000
/** The watchdog acts above this share of the pid budget and aims below TARGET_SHARE. */
export const WATCHDOG_SHARE = 0.8
export const WATCHDOG_TARGET_SHARE = 0.65
export const TERM_GRACE_MS = 5_000

export interface OwnerChat {
  id: string
  projectId: string
  worktreePath: string
  archived: boolean
}
export interface OwnerProject {
  id: string
  path: string
}
export interface OwnerMap {
  chats: OwnerChat[]
  projects: OwnerProject[]
  /** Folders under which a process counts as an agent's even without a chat or a project (e.g. ~/.gora). */
  agentRoots: string[]
}
export interface ChatActivity {
  /** A run, an open task or a background wait: nothing of this chat may be stopped. */
  active: boolean
  /** Epoch ms of the last sign of life (messages, runs); 0 when unknown. */
  lastActivityAt: number
}

export interface AgentProcessGroup {
  pgid: number
  leaderPid: number
  /** Start time of the leader (identity against pid reuse). */
  startTicks: number
  pids: number[]
  /** Processes + threads this group costs the pid budget. */
  threads: number
  kind: ProcessKind
  /** The most telling command of the group. */
  cmd: string
  cwd: string | null
  ports: number[]
  startedAt: number
  chatId: string | null
  projectId: string | null
  /** The preview runner started it (it has its own idle logic). */
  managed: boolean
  /** Descends from this server process (an engine's own tool process). */
  inServerTree: boolean
  /** Ms since the owner's last sign of life (the group's age for an orphan). */
  idleMs: number
  /** Why it may not be stopped by the janitor, or null when it may. */
  protectedBy: "active" | "service" | "engine" | "managed" | "kept" | "terminal" | null
}

export type EvictionReason = "idle" | "archived" | "cap" | "pids" | "short-lived" | "owner" | "agent" | "chat-closed" | "shutdown"

export interface EvictionEvent {
  at: number
  reason: EvictionReason
  pgid: number
  cmd: string
  port: number | null
  chatId: string | null
  projectId: string | null
  threads: number
}

/** A preview the runner has up, as the supervisor sees it (the watchdog may stop an unwatched one). */
export interface PreviewProcess {
  key: string
  projectId: string
  chatId: string | null
  name: string
  phase: string
  port: number | null
  pid: number | null
  startedAt: number | null
  lastUsedAt: number
  /** An open pane (or a page request just now) holds it: never evicted. */
  viewerActive: boolean
}

export interface SupervisorDeps {
  now(): number
  table(): ProcInfo[]
  ports(pids: number[]): Map<number, number[]>
  budget(): PidBudget | null
  owners(): OwnerMap
  activity(chatId: string): ChatActivity
  /** Same for a group attributed to a project only: the newest activity of any of its chats. */
  projectActivity(projectId: string): ChatActivity
  settings(): AgentProcessSettings
  /** Leaders of the preview runner's previews. */
  managedPids(): Set<number>
  /** The runner's previews (running or starting) with their owner chat and viewer state. */
  previews?(): PreviewProcess[]
  /** Stop one running preview nobody looks at; false when it is in use now or gone. The runner decides, at the last moment. */
  evictPreview?(key: string): Promise<boolean>
  /** Shell pids of the owner's open terminals: whatever runs under one is in use by a person and never touched. */
  terminalPids?(): Set<number>
  /** Does this folder (a chat's worktree or a project) carry the owner's/agent's «keep running» marker? */
  keepRunning(root: string): boolean
  selfPid: number
  /** Signal a whole group; returns false when it was gone. */
  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): boolean
  log(line: string): void
  onEviction?(event: EvictionEvent): void
  sleep(ms: number): Promise<void>
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`)
const norm = (path: string): string => (path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path)

export class AgentProcessSupervisor {
  private firstSeen = new Map<string, number>()
  private readonly events: EvictionEvent[] = []
  private lastWatchdogAt = 0
  private lastScanned: { at: number; groups: AgentProcessGroup[] } = { at: 0, groups: [] }

  constructor(private readonly deps: SupervisorDeps) {}

  /** Ancestors of this server process (never signalled). */
  private ancestors(byPid: Map<number, ProcInfo>): Set<number> {
    const result = new Set<number>([this.deps.selfPid, 1])
    const self = byPid.get(this.deps.selfPid)
    if (self) result.add(self.pgid)
    for (let pid = byPid.get(this.deps.selfPid)?.ppid; pid && !result.has(pid); pid = byPid.get(pid)?.ppid) result.add(pid)
    return result
  }

  private descendantsOfSelf(table: ProcInfo[]): Set<number> {
    const tree = new Set<number>([this.deps.selfPid])
    for (let grew = true; grew; ) {
      grew = false
      for (const proc of table) if (!tree.has(proc.pid) && tree.has(proc.ppid)) { tree.add(proc.pid); grew = true }
    }
    return tree
  }

  /** Every agent-owned process group right now, with ownership and protection. */
  scan(): AgentProcessGroup[] {
    const now = this.deps.now()
    const table = this.deps.table()
    const byPid = new Map(table.map((proc) => [proc.pid, proc]))
    const never = this.ancestors(byPid)
    const tree = this.descendantsOfSelf(table)
    const owners = this.deps.owners()
    const chats = owners.chats.map((chat) => ({ ...chat, worktreePath: norm(chat.worktreePath) })).sort((a, b) => b.worktreePath.length - a.worktreePath.length)
    const projects = owners.projects.map((project) => ({ ...project, path: norm(project.path) })).sort((a, b) => b.path.length - a.path.length)
    const roots = owners.agentRoots.map(norm)
    const managed = this.deps.managedPids()
    const terminals = this.deps.terminalPids?.() ?? new Set<number>()
    const underTerminal = (proc: ProcInfo): boolean => {
      if (terminals.size === 0) return false
      for (let pid: number | undefined = proc.pid, depth = 0; pid && depth < 24; pid = byPid.get(pid)?.ppid, depth += 1) if (terminals.has(pid)) return true
      return false
    }

    const members = new Map<number, ProcInfo[]>()
    for (const proc of table) {
      if (never.has(proc.pid) || never.has(proc.pgid)) continue
      const list = members.get(proc.pgid) ?? []
      list.push(proc)
      members.set(proc.pgid, list)
    }

    const attribute = (procs: ProcInfo[]): { chatId: string | null; projectId: string | null; agentOwned: boolean } => {
      const paths = procs.flatMap((proc) => [proc.cwd, ...proc.cmd.split(/\s+/).filter((word) => word.startsWith("/"))]).filter((path): path is string => !!path).map(norm)
      for (const chat of chats) if (paths.some((path) => within(path, chat.worktreePath))) return { chatId: chat.id, projectId: chat.projectId, agentOwned: true }
      for (const project of projects) if (paths.some((path) => within(path, project.path))) return { chatId: null, projectId: project.id, agentOwned: true }
      return { chatId: null, projectId: null, agentOwned: paths.some((path) => roots.some((root) => within(path, root))) }
    }

    // Workers of a service (a database's backends and writers) are the service's, whatever their own command says.
    const serviceRoots = new Set(table.filter((proc) => classifyGroup([proc.cmd], false) === "service").map((proc) => proc.pid))
    const underService = (proc: ProcInfo): boolean => {
      for (let pid: number | undefined = proc.ppid, depth = 0; pid && depth < 12; pid = byPid.get(pid)?.ppid, depth += 1) if (serviceRoots.has(pid)) return true
      return false
    }
    const keepCache = new Map<string, boolean>()
    const kept = (root: string | null): boolean => {
      if (!root) return false
      if (!keepCache.has(root)) {
        let value = false
        try { value = this.deps.keepRunning(root) } catch { /* unreadable: not kept */ }
        keepCache.set(root, value)
      }
      return keepCache.get(root) ?? false
    }
    const candidates = [...members].map(([pgid, procs]) => ({ pgid, procs, owner: attribute(procs) })).filter((entry) => entry.owner.agentOwned)
    const portsByPid = this.deps.ports(candidates.flatMap((entry) => entry.procs.map((proc) => proc.pid)))
    const archived = new Map(chats.map((chat) => [chat.id, chat.archived]))
    const chatRoot = new Map(chats.map((chat) => [chat.id, chat.worktreePath]))
    const projectRoot = new Map(projects.map((project) => [project.id, project.path]))
    const groups: AgentProcessGroup[] = []
    const seenKeys = new Set<string>()
    for (const { pgid, procs, owner } of candidates) {
      const leader = procs.find((proc) => proc.pid === pgid) ?? procs.slice().sort((a, b) => a.startTicks - b.startTicks)[0]!
      const ports = [...new Set(procs.flatMap((proc) => portsByPid.get(proc.pid) ?? []))].sort((a, b) => a - b)
      const kind = procs.some(underService) ? "service" : classifyGroup(procs.map((proc) => proc.cmd), ports.length > 0)
      const key = `${leader.pid}:${leader.startTicks}`
      seenKeys.add(key)
      if (!this.firstSeen.has(key)) this.firstSeen.set(key, now)
      const startedAt = Math.min(...procs.map((proc) => proc.startedAt || now))
      const activity = owner.chatId ? this.deps.activity(owner.chatId) : owner.projectId ? this.deps.projectActivity(owner.projectId) : null
      const active = activity?.active ?? false
      const lastActivity = activity ? Math.max(activity.lastActivityAt, 0) : 0
      const orphanClock = this.firstSeen.get(key) ?? now
      // ...and never longer than the group lives: a browser started a moment ago in a quiet project (a picture of the canvas) is not idle
      const idleMs = Math.max(0, Math.min(now - (lastActivity > 0 ? lastActivity : orphanClock), now - startedAt))
      const inServerTree = procs.some((proc) => tree.has(proc.pid))
      const cmdProc = procs.find((proc) => classifyGroup([proc.cmd], false) === "dev-server") ?? leader
      const isManaged = procs.some((proc) => managed.has(proc.pid))
      const inTerminal = procs.some(underTerminal)
      groups.push({
        pgid,
        leaderPid: leader.pid,
        startTicks: leader.startTicks,
        pids: procs.map((proc) => proc.pid).sort((a, b) => a - b),
        threads: procs.reduce((sum, proc) => sum + proc.threads, 0),
        kind,
        cmd: redactCommand(cmdProc.cmd).slice(0, 300),
        cwd: leader.cwd ?? procs.find((proc) => proc.cwd)?.cwd ?? null,
        ports,
        startedAt,
        chatId: owner.chatId,
        projectId: owner.projectId,
        managed: isManaged,
        inServerTree,
        idleMs: archived.get(owner.chatId ?? "") ? Number.MAX_SAFE_INTEGER : idleMs,
        protectedBy: isManaged ? "managed" : kind === "engine" ? "engine" : kind === "service" ? "service" : inTerminal ? "terminal" : active ? "active" : kept(owner.chatId ? chatRoot.get(owner.chatId) ?? null : null) || kept(owner.projectId ? projectRoot.get(owner.projectId) ?? null : null) ? "kept" : null,
      })
    }
    for (const key of this.firstSeen.keys()) if (!seenKeys.has(key)) this.firstSeen.delete(key)
    this.lastScanned = { at: now, groups }
    return groups
  }

  /** The newest scan, whoever ran it (the status bar reads this; it never scans). */
  lastScan(): { at: number; groups: AgentProcessGroup[] } {
    return this.lastScanned
  }

  /**
   * Stop groups: re-check each is still the same process, TERM them all, wait one grace, KILL what is left.
   * Returns the threads freed (groups that were gone or refused count 0).
   */
  async stopMany(
    items: Array<{ group: Pick<AgentProcessGroup, "pgid" | "leaderPid" | "startTicks" | "cmd" | "threads" | "ports" | "chatId" | "projectId">; reason: EvictionReason }>,
  ): Promise<{ freed: number; events: EvictionEvent[] }> {
    const done: EvictionEvent[] = []
    if (items.length === 0) return { freed: 0, events: done }
    const current = this.deps.table()
    const byPid = new Map(current.map((proc) => [proc.pid, proc]))
    const never = this.ancestors(byPid)
    const sent: typeof items = []
    for (const item of items) {
      const { group } = item
      const leader = byPid.get(group.leaderPid)
      const same = leader ? leader.startTicks === group.startTicks && leader.pgid === group.pgid : current.some((proc) => proc.pgid === group.pgid)
      if (!same || group.pgid <= 1 || never.has(group.pgid)) continue
      this.deps.signalGroup(group.pgid, "SIGTERM")
      sent.push(item)
    }
    if (sent.length === 0) return { freed: 0, events: done }
    await this.deps.sleep(TERM_GRACE_MS)
    const left = new Set(this.deps.table().map((proc) => proc.pgid))
    let freed = 0
    for (const { group, reason } of sent) {
      if (left.has(group.pgid)) this.deps.signalGroup(group.pgid, "SIGKILL")
      const event: EvictionEvent = { at: this.deps.now(), reason, pgid: group.pgid, cmd: group.cmd.slice(0, 160), port: group.ports[0] ?? null, chatId: group.chatId, projectId: group.projectId, threads: group.threads }
      this.events.push(event)
      done.push(event)
      this.deps.log(`[agent-processes] stopped group ${group.pgid} (${reason}${event.port ? `, port ${event.port}` : ""}, ${group.threads} threads): ${event.cmd}`)
      try { this.deps.onEviction?.(event) } catch { /* a notification must never break the sweep */ }
      freed += group.threads
    }
    while (this.events.length > 30) this.events.shift()
    return { freed, events: done }
  }

  private record(event: EvictionEvent): void {
    this.events.push(event)
    while (this.events.length > 30) this.events.shift()
    this.deps.log(`[agent-processes] stopped ${event.cmd} (${event.reason}${event.port ? `, port ${event.port}` : ""}, ${event.threads} threads)`)
    try { this.deps.onEviction?.(event) } catch { /* a notification must never break the sweep */ }
  }

  /** Running previews with no viewer, longest unused first, with what they cost the pid budget (the threads of their process group). */
  private idlePreviews(groups: AgentProcessGroup[]): Array<{ preview: PreviewProcess; pgid: number; threads: number }> {
    const out: Array<{ preview: PreviewProcess; pgid: number; threads: number }> = []
    for (const preview of this.previews()) {
      if (preview.phase !== "running" || preview.viewerActive) continue
      const group = preview.pid === null ? undefined : groups.find((candidate) => candidate.managed && candidate.pids.includes(preview.pid!))
      out.push({ preview, pgid: group?.pgid ?? 0, threads: group?.threads ?? 1 })
    }
    return out.sort((a, b) => a.preview.lastUsedAt - b.preview.lastUsedAt)
  }

  /** The runner's previews (empty where there is no runner). */
  previews(): PreviewProcess[] {
    try {
      return this.deps.previews?.() ?? []
    } catch {
      return []
    }
  }

  async stop(group: Parameters<AgentProcessSupervisor["stopMany"]>[0][number]["group"], reason: EvictionReason): Promise<number> {
    return (await this.stopMany([{ group, reason }])).freed
  }

  recentEvictions(): EvictionEvent[] {
    return this.events.slice().reverse()
  }

  /** What one janitor pass stops, in order, with the reason. Pure over a scan; `sweep` runs it. */
  plan(groups: AgentProcessGroup[], settings: AgentProcessSettings = this.deps.settings()): Array<{ group: AgentProcessGroup; reason: EvictionReason }> {
    const owners = this.deps.owners()
    const archivedChats = new Set(owners.chats.filter((chat) => chat.archived).map((chat) => chat.id))
    const picked = new Map<number, { group: AgentProcessGroup; reason: EvictionReason }>()
    const idleLimit = settings.idleMinutes > 0 ? settings.idleMinutes * 60_000 : Infinity
    for (const group of groups) {
      if (group.protectedBy) continue
      if (group.chatId && archivedChats.has(group.chatId)) { picked.set(group.pgid, { group, reason: "archived" }); continue }
      if (group.kind === "dev-server" && group.idleMs >= idleLimit) { picked.set(group.pgid, { group, reason: "idle" }); continue }
      if (group.kind === "short" && settings.cleanShortLived && !group.inServerTree && group.chatId && group.idleMs >= SHORT_LIVED_GRACE_MS) picked.set(group.pgid, { group, reason: "short-lived" })
    }
    // The cap: per project, dev servers beyond it, oldest idle first; an active one is never a victim.
    const byProject = new Map<string, AgentProcessGroup[]>()
    for (const group of groups) {
      if (group.kind !== "dev-server" || group.managed || !group.projectId) continue
      const list = byProject.get(group.projectId) ?? []
      list.push(group)
      byProject.set(group.projectId, list)
    }
    for (const list of byProject.values()) {
      const alive = list.filter((group) => !picked.has(group.pgid))
      let excess = alive.length - settings.capPerProject
      if (excess <= 0) continue
      for (const victim of alive.filter((group) => !group.protectedBy).sort((a, b) => b.idleMs - a.idleMs)) {
        if (excess <= 0) break
        picked.set(victim.pgid, { group: victim, reason: "cap" })
        excess -= 1
      }
    }
    return [...picked.values()]
  }

  async sweep(): Promise<EvictionEvent[]> {
    const settings = this.deps.settings()
    return (await this.stopMany(this.plan(this.scan(), settings))).events
  }

  /** The watchdog: above WATCHDOG_SHARE of the pid budget, evict idle agent processes oldest-first. Never an active chat's. */
  async watchdog(): Promise<{ budget: PidBudget | null; evicted: EvictionEvent[] }> {
    const budget = this.deps.budget()
    if (!budget || budget.max === null || budget.share === null || budget.share < WATCHDOG_SHARE) return { budget, evicted: [] }
    this.lastWatchdogAt = this.deps.now()
    const need = budget.current - budget.max * WATCHDOG_TARGET_SHARE
    const groups = this.scan()
    // Previews first: nobody has to be told, they start again from the pane. Never one with a viewer.
    const idlePreviews = this.idlePreviews(groups)
    const candidates = groups
      .filter((group) => !group.protectedBy && (group.kind === "dev-server" || (group.kind === "short" && group.chatId !== null && !group.inServerTree)))
      .sort((a, b) => b.idleMs - a.idleMs)
    this.deps.log(`[agent-processes] pid budget ${budget.current}/${budget.max} (${Math.round(budget.share * 100)}%): ${idlePreviews.length} idle preview(s) and ${candidates.length} idle agent process group(s) can go`)
    const events: EvictionEvent[] = []
    let covered = 0
    for (const item of idlePreviews) {
      if (covered >= need) break
      if (!(await this.deps.evictPreview?.(item.preview.key))) continue
      covered += item.threads
      const event: EvictionEvent = { at: this.deps.now(), reason: "pids", pgid: item.pgid, cmd: `preview ${item.preview.name}`.slice(0, 160), port: item.preview.port, chatId: item.preview.chatId, projectId: item.preview.projectId, threads: item.threads }
      this.record(event)
      events.push(event)
    }
    const chosen: typeof candidates = []
    for (const group of candidates) {
      if (covered >= need) break
      chosen.push(group)
      covered += group.threads
    }
    events.push(...(await this.stopMany(chosen.map((group) => ({ group, reason: "pids" as const })))).events)
    return { budget: this.deps.budget() ?? budget, evicted: events }
  }

  /** Stop what a closed chat left (archive, delete, task done or cancelled). An active chat's groups are skipped. */
  async stopForChat(chatId: string, reason: EvictionReason = "chat-closed", options: { force?: boolean } = {}): Promise<number> {
    return this.stopForChats([chatId], reason, options)
  }

  /** Several closed chats with one scan. */
  async stopForChats(chatIds: Iterable<string>, reason: EvictionReason = "chat-closed", options: { force?: boolean } = {}): Promise<number> {
    const wanted = new Set(chatIds)
    const items = this.scan()
      .filter((group) => group.chatId !== null && wanted.has(group.chatId) && !group.managed && group.kind !== "service" && group.kind !== "engine" && group.protectedBy !== "terminal" && (group.protectedBy !== "active" || options.force))
      .map((group) => ({ group, reason }))
    return (await this.stopMany(items)).events.length
  }

  /** Server shutdown: stop every agent dev server and short-lived leftover this server can attribute. */
  async stopAll(reason: EvictionReason = "shutdown"): Promise<number> {
    const items = this.scan()
      .filter((group) => !group.managed && group.kind !== "service" && group.kind !== "engine" && group.protectedBy !== "kept" && group.protectedBy !== "terminal")
      .map((group) => ({ group, reason }))
    return (await this.stopMany(items)).events.length
  }

  /** The owner (or the agent itself) stops one group of a project from the list. Only what a fresh scan still shows. */
  async stopByPgid(pgid: number, reason: "owner" | "agent", scope: { projectId?: string | null } = {}): Promise<{ ok: boolean; error?: string }> {
    const group = this.scan().find((entry) => entry.pgid === pgid)
    if (!group) return { ok: false, error: "not-found" }
    if (scope.projectId !== undefined && group.projectId !== scope.projectId) return { ok: false, error: "other-project" }
    if (group.kind === "engine") return { ok: false, error: "engine" }
    if (group.protectedBy === "service" && reason === "agent") return { ok: false, error: "service" }
    await this.stop(group, reason)
    return { ok: true }
  }

  /** The cap's answer for an agent about to start one more dev server in a project. */
  capStatus(projectId: string): { count: number; cap: number; full: boolean; hint: string | null } {
    const cap = this.deps.settings().capPerProject
    const count = this.scan().filter((group) => group.projectId === projectId && group.kind === "dev-server" && !group.managed).length
    const full = count >= cap
    return { count, cap, full, hint: full ? capHint(count) : null }
  }

  /** The cgroup's pid budget, read now (cheap: two small files). */
  budgetNow(): PidBudget | null {
    return this.deps.budget()
  }

  lastWatchdog(): number {
    return this.lastWatchdogAt
  }
}

/** The hint an agent gets when its project is at the cap (model-facing, English; the owner sees the Russian one in the UI). */
export function capHint(count: number): string {
  return `The project already has ${count} dev servers running (one per project is usually enough). Reuse a running one, or stop one you no longer need with the agent_processes tool (action stop) before starting another.`
}

export function createDefaultSupervisorDeps(overrides: Partial<SupervisorDeps> & Pick<SupervisorDeps, "owners" | "activity" | "projectActivity" | "settings">): SupervisorDeps {
  return {
    now: () => Date.now(),
    table: () => readProcessTable(),
    ports: (pids) => readListeningPorts(pids),
    budget: () => readPidBudget(),
    managedPids: () => new Set(),
    keepRunning: (root) => existsSync(`${root}/.gora/keep-running`),
    selfPid: process.pid,
    signalGroup: (pgid, signal) => {
      try {
        process.kill(-pgid, signal)
        return true
      } catch {
        return false
      }
    },
    log: (line) => console.log(line),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    ...overrides,
  }
}
