/**
 * Memory and CPU caps for background shells (background-bash.ts).
 *
 * Two ways, whichever the host allows:
 *  1. A cgroup v2 of its own per shell, when the cgroup tree is writable for this process (a server started with a
 *     delegated, read-write cgroup mount): `memory.max` (swap off) and `cpu.max` are set before the shell runs, so the
 *     kernel enforces them for the whole process tree and an over-limit shell is killed by the kernel (OOM) alone.
 *     In rootless Docker the container's `/sys/fs/cgroup` is mounted read-only (checked on the Gora server), so this
 *     way is only used where the mount was made writable.
 *  2. A memory watch, everywhere on Linux: every few seconds the resident memory of the shell's process group is
 *     summed from `/proc`; over the cap the group is killed and the shell says why. The CPU is not capped here; the
 *     shell already runs at a low priority (nice 10).
 * `GORA_BG_SHELL_MEM_MB` (default 4096, 0 = no cap), `GORA_BG_SHELL_CPU_PERCENT` (default 0 = none; 100 = one core,
 * cgroup only), `GORA_BG_SHELL_CGROUP_ROOT` (default /sys/fs/cgroup).
 */
import { accessSync, constants, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs"
import path from "node:path"

export interface ShellCaps { memoryBytes: number; cpuPercent: number }

export const DEFAULT_SHELL_MEMORY_MB = 4096
export const MEMORY_WATCH_INTERVAL_MS = 5_000

export function shellCaps(env: NodeJS.ProcessEnv = process.env): ShellCaps {
  const mem = env.GORA_BG_SHELL_MEM_MB === undefined || env.GORA_BG_SHELL_MEM_MB === "" ? DEFAULT_SHELL_MEMORY_MB : Number(env.GORA_BG_SHELL_MEM_MB)
  const cpu = Number(env.GORA_BG_SHELL_CPU_PERCENT)
  return {
    memoryBytes: Number.isFinite(mem) && mem > 0 ? Math.floor(mem) * 1024 * 1024 : 0,
    cpuPercent: Number.isFinite(cpu) && cpu > 0 ? Math.min(cpu, 6400) : 0,
  }
}

export function cgroupRoot(env: NodeJS.ProcessEnv = process.env): string { return env.GORA_BG_SHELL_CGROUP_ROOT || "/sys/fs/cgroup" }

/** Whether a cgroup of ours can be created under the root: cgroup v2, a writable tree, the memory controller on offer. */
export function cgroupWritable(root = cgroupRoot()): boolean {
  try {
    if (!existsSync(path.join(root, "cgroup.controllers"))) return false
    accessSync(root, constants.W_OK)
    return readFileSync(path.join(root, "cgroup.controllers"), "utf8").split(/\s+/).includes("memory")
  } catch { return false }
}

export interface ShellCgroup { dir: string }

/** The cgroup of one shell with its caps written, or null when the tree cannot be written (the memory watch covers memory). */
export function createShellCgroup(id: string, caps: ShellCaps, root = cgroupRoot()): ShellCgroup | null {
  if (!caps.memoryBytes && !caps.cpuPercent) return null
  if (!cgroupWritable(root)) return null
  const parent = path.join(root, "gora-bg")
  const dir = path.join(parent, id)
  try {
    mkdirSync(parent, { recursive: true })
    // The controllers a child cgroup may use are enabled on the parent.
    try { writeFileSync(path.join(root, "cgroup.subtree_control"), "+memory +cpu") } catch { /* already on, or the host forbids it */ }
    try { writeFileSync(path.join(parent, "cgroup.subtree_control"), "+memory +cpu") } catch { /* idem */ }
    mkdirSync(dir)
    if (caps.memoryBytes) {
      writeFileSync(path.join(dir, "memory.max"), String(caps.memoryBytes))
      try { writeFileSync(path.join(dir, "memory.swap.max"), "0") } catch { /* no swap accounting */ }
    }
    if (caps.cpuPercent) writeFileSync(path.join(dir, "cpu.max"), `${Math.round(caps.cpuPercent * 1000)} 100000`)
    return { dir }
  } catch {
    removeShellCgroup({ dir })
    return null
  }
}

export function removeShellCgroup(cgroup: ShellCgroup): void {
  try { rmdirSync(cgroup.dir) } catch { /* still has processes, or already gone: the kernel removes it when empty */ }
}

/** The command that puts itself into the cgroup, then becomes the shell: `sh -c 'echo $$ > dir/cgroup.procs; exec "$@"' sh file args…` (when the write is refused the shell runs anyway and says so on stderr). */
export function withinCgroup(cgroup: ShellCgroup, spawnSpec: { file: string; args: string[] }): { file: string; args: string[] } {
  return { file: "/bin/sh", args: ["-c", `echo $$ > "${cgroup.dir}/cgroup.procs" 2>/dev/null || echo "gora: the memory cap of this shell could not be applied (the cgroup refused it); the shell runs under the memory watch only" >&2; exec "$@"`, "sh", spawnSpec.file, ...spawnSpec.args] }
}

/**
 * Resident memory of a shell's whole tree (Linux, from /proc): the processes of the process group `pgid` and every
 * descendant of the shell by parent pid, so a child that opened its own session (`setsid`) is still counted. Pages shared
 * with other processes (libraries, mapped files) are not counted twice: the anonymous part (resident less shared) is summed.
 * null where /proc is not there.
 */
export function groupResidentBytes(pgid: number, procRoot = "/proc", pageSize = 4096): number | null {
  const members = shellTreePids(pgid, procRoot)
  if (members === null) return null
  let pages = 0
  for (const pid of members) {
    try {
      const statm = readFileSync(path.join(procRoot, String(pid), "statm"), "utf8").split(" ")
      pages += Math.max(0, (Number(statm[1]) || 0) - (Number(statm[2]) || 0))
    } catch { /* gone */ }
  }
  return pages * pageSize
}

/** Every pid of a shell: its process group plus all descendants by parent pid. null where /proc is not there. */
export function shellTreePids(pgid: number, procRoot = "/proc"): Set<number> | null {
  let entries: string[]
  try { entries = readdirSync(procRoot) } catch { return null }
  const parentOf = new Map<number, number>()
  const members = new Set<number>([pgid])
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    try {
      const stat = readFileSync(path.join(procRoot, entry, "stat"), "utf8")
      // `pid (comm) state ppid pgrp …`: comm may hold spaces and parentheses, so cut at the last `)`.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      parentOf.set(Number(entry), Number(rest[1]))
      if (Number(rest[2]) === pgid) members.add(Number(entry))
    } catch { /* the process ended while it was read */ }
  }
  for (let grew = true; grew;) {
    grew = false
    for (const [pid, ppid] of parentOf) if (!members.has(pid) && members.has(ppid)) { members.add(pid); grew = true }
  }
  return members
}

/** Watch the memory of a shell's process group; `onExceed(bytes)` once when it goes over `limitBytes`. Returns the stop function. */
export function watchGroupMemory(pgid: number, limitBytes: number, onExceed: (bytes: number) => void, options: { intervalMs?: number; read?: (pgid: number) => number | null } = {}): () => void {
  if (!limitBytes || !Number.isFinite(pgid) || pgid <= 1) return () => undefined
  const read = options.read ?? ((id: number) => groupResidentBytes(id))
  const timer = setInterval(() => {
    const bytes = read(pgid)
    if (bytes !== null && bytes > limitBytes) { clearInterval(timer); onExceed(bytes) }
  }, options.intervalMs ?? MEMORY_WATCH_INTERVAL_MS)
  timer.unref?.()
  return () => clearInterval(timer)
}
