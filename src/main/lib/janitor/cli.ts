/**
 * Dry-run report of the janitor against a profile, outside the server:
 *
 *   tsx src/main/lib/janitor/cli.ts --db <agents.db> --home <agents home> --artifacts <task-artifacts> [--docker <host>,...]
 *
 * ALWAYS a dry run (there is no flag to make it real): the database is read through `sqlite3 -readonly`, the docker calls
 * are listings, nothing is deleted, stopped or signalled. The real passes run inside gora-server (job.ts).
 */
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { getJson } from "../db/kv"
import { selectIdleLocalModels } from "../local-models/idle"
import type { LocalModelRecord } from "../local-models/types"
import { formatGb } from "./policy"
import { realDeps, runJanitor, type DockerDaemon } from "./service"
import { normalizeJanitorSettings } from "./settings"

const arg = (name: string, fallback?: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  const value = i >= 0 ? process.argv[i + 1] : fallback
  if (!value) throw new Error(`missing --${name}`)
  return value
}

const dbPath = arg("db")
const home = arg("home")
const artifacts = arg("artifacts", join(dbPath, "..", "..", "task-artifacts"))
const hosts = arg("docker", "").split(",").map((h) => h.trim()).filter(Boolean)

const quote = (value: unknown): string => (typeof value === "number" ? String(value) : `'${String(value).replace(/'/g, "''")}'`)
const sqlite = {
  prepare: (sql: string) => ({
    all: (...params: unknown[]) => {
      let i = 0
      const text = sql.replace(/\?/g, () => quote(params[i++]))
      const out = execFileSync("sqlite3", ["-readonly", "-json", dbPath, text], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim()
      return out ? (JSON.parse(out) as unknown[]) : []
    },
    get: (...params: unknown[]) => (sqlite.prepare(sql).all(...params) as unknown[])[0],
    run: () => { throw new Error("read-only") },
  }),
}

const daemons: DockerDaemon[] = hosts.map((host, index) => ({ label: index === 0 ? "rootless" : "root", host, agents: index === 0 }))
const settings = normalizeJanitorSettings(getJson<unknown>("janitor.settings", sqlite))

// A dry run may only LIST: anything but these docker subcommands is refused here, whatever the janitor asks.
const READ_ONLY = [["ps"], ["inspect"], ["system", "df"], ["image", "ls"]]
const base = realDeps({})
let sizeBudget = Number(process.env.JANITOR_SIZE_BUDGET_MS ?? 600_000)

const deps = realDeps({
  docker: (daemon, args, options) => (READ_ONLY.some((prefix) => prefix.every((word, i) => args[i] === word)) ? base.docker(daemon, args, options) : Promise.reject(new Error(`dry run: refused docker ${args.join(" ")}`))),
  size: async (path) => {
    // du on a slow disk: a budget for the whole report, after it sizes are «unknown» (partial) and the list is still complete.
    if (sizeBudget <= 0) return { bytes: 0, partial: true }
    const started = Date.now()
    const result = await base.size(path)
    sizeBudget -= Date.now() - started
    return result
  },
  sqlite: () => sqlite,
  settings: () => settings,
  worktreesRoot: join(home, ".gora", "worktrees"),
  artifactsRoot: artifacts,
  agentHome: home,
  daemons: () => daemons,
  pinnedChatIds: () => new Set(getJson<{ ids?: string[] }>("kanban.pinnedChats", sqlite)?.ids ?? []),
  idleLocalModels: async (s) => {
    const records = getJson<{ models?: LocalModelRecord[] }>("local-models.v1", sqlite)?.models ?? []
    return selectIdleLocalModels(records, { now: Date.now(), idleMinutes: s.localModelIdleMinutes, lastUsed: getJson<Record<string, number>>("localModels.lastUsed", sqlite) ?? {}, activeProviderIds: new Set() }).map((c) => ({ name: c.record.name, idleMs: c.idleMs }))
  },
  signal: () => { throw new Error("dry run") },
  rm: () => { throw new Error("dry run") },
  log: () => undefined,
})

async function main() {
  const report = await runJanitor(deps, { dryRun: true })
  const gb = (bytes: number) => `${formatGb(bytes)} GB`
  console.log(`DRY RUN (nothing changed) - ${new Date(report.finishedAt).toISOString()}`)
  console.log(`settings: ${JSON.stringify(settings)}`)
  console.log(`WOULD FREE ~${gb(report.freedBytes)}; stop ${report.containersStopped} container(s), remove ${report.containersRemoved}; remove ${report.worktreesRemoved} worktree(s), strip ${report.worktreesStripped}; ${report.artifactsRemoved} artifact folder(s); ${report.zombies} zombie(s)`)
  for (const area of ["containers", "localModel", "worktrees", "artifacts", "docker", "caches", "processes"] as const) {
    const items = report.actions.filter((a) => a.area === area)
    if (items.length === 0) continue
    const total = items.reduce((sum, a) => sum + a.bytes, 0)
    console.log(`\n== ${area}: ${items.length} item(s)${total ? `, ~${gb(total)}` : ""}`)
    for (const a of items.slice(0, 40)) console.log(`  ${a.kind.padEnd(6)} ${a.bytes ? gb(a.bytes).padStart(9) : "         "}${a.approx ? "~" : " "} ${a.target}  [${a.reason}]${a.owner?.projectId ? ` project=${a.owner.projectId}` : ""}`)
    if (items.length > 40) console.log(`  ... and ${items.length - 40} more`)
  }
  if (report.askFirst.length) console.log(`\nASK THE OWNER FIRST (no rule covers these): ${report.askFirst.length}`)
  if (report.errors.length) console.log(`\nstep errors: ${report.errors.join(" | ")}`)
}

void main().catch((error) => { console.error(error); process.exit(1) })
