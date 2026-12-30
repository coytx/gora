/**
 * What Node answers while `design.*` of gora-core works (native/crates/core/src/services/design/host.rs): the profile
 * store, the stored structure layers, tasks, the commit of generated code, the asset store and the browser.
 */
import { createHash } from "node:crypto"
import { getAssetStore } from "../assets/service"
import { captureDetailed, findBrowser } from "../chat-files/screenshot-tool"
import { kv, type KvSqlite } from "../db/kv"
import { registerHostHandler, type HostHandler } from "../native/host"
import { groupsKey } from "../structure/groups"
import { activeClaims, structureKeys } from "../structure/kv-store"
import { buildStructureView, defaultIsChatActive } from "../structure/view"
import { isBranchSource } from "../../../shared/project-branches"
import type { BuildDeps, DesignTaskSpec, ExistingTask, MadeTask } from "./pipeline/build"
import { commitGenerated, serverGroupsOf } from "./pipeline/build"
import type { ShotAssets } from "./shots"
import type { BuildTaskSpec } from "../structure/plan-build"
import type { StructureView } from "../../../shared/structure"

/** Tests put their own store, view and tasks here; the server uses the process's. */
export interface DesignHostSeams {
  sqlite?: KvSqlite
  assets?: () => ShotAssets
  view?: (projectId: string, now: number) => StructureView
  orchestratorChat?: (projectId: string) => string | null
  taskByKey?: (chatId: string, key: string) => ExistingTask | null
  createTask?: (projectId: string, spec: DesignTaskSpec) => Promise<MadeTask>
  server?: (projectId: string) => Promise<BuildDeps["server"]>
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")
const conflict = () => Object.assign(new Error("the record changed since it was read"), { code: "CONFLICT" })

let seams: DesignHostSeams = {}
let registered = false

export function registerDesignHost(own?: DesignHostSeams): void {
  if (own) seams = own
  if (registered) return
  registered = true
  const on = <P>(name: string, handler: (params: P, body: Buffer) => ReturnType<HostHandler>) =>
    registerHostHandler(`design.${name}`, ({ params, body }) => handler(params as P, body))

  on<{ key: string }>("kvGet", ({ key }) => {
    const value = kv.get(key, seams.sqlite)
    return value === null ? { value: { found: false } } : { value: { found: true }, body: Buffer.from(value, "utf8") }
  })
  // synchronous from the check to the write, so nothing of Node comes between them
  on<{ key: string; expect?: string | null }>("kvSet", ({ key, expect }, body) => {
    if (expect !== undefined) {
      const now = kv.get(key, seams.sqlite)
      if ((now === null ? null : sha256(now)) !== expect) throw conflict()
    }
    kv.set(key, body.toString("utf8"), seams.sqlite)
  })

  on<{ projectId: string; now: number }>("structureStored", ({ projectId, now }) => {
    const sqlite = seams.sqlite
    const parts: Array<[string, number]> = []
    const chunks: Buffer[] = []
    const add = (name: string, key: string) => {
      const value = kv.get(key, sqlite)
      if (value === null) return null
      const bytes = Buffer.from(value, "utf8")
      parts.push([name, bytes.length])
      chunks.push(bytes)
      return value
    }
    add("mode", structureKeys.mode(projectId))
    add("plan", structureKeys.plan(projectId))
    add("snapshot", structureKeys.code(projectId, "main"))
    add("logic", structureKeys.logic(projectId, "main"))
    add("reported", structureKeys.reported(projectId))
    add("claims", structureKeys.claims(projectId))
    add("groups", groupsKey(projectId))
    add("notes", structureKeys.notes(projectId))
    add("processes", structureKeys.processes(projectId))
    let sources: unknown = []
    try { sources = JSON.parse(add("codeIndex", structureKeys.codeIndex(projectId)) ?? "[]") } catch { /* no overlays */ }
    for (const source of Array.isArray(sources) ? sources : []) {
      if (typeof source === "string" && source !== "main" && !isBranchSource(source)) add(`overlay:${source}`, structureKeys.code(projectId, source))
    }
    const activeChats = activeClaims(projectId, now, defaultIsChatActive, sqlite).claims.map((c) => c.chatId)
    return { value: { parts, activeChats }, body: Buffer.concat(chunks) }
  })

  // the structure plan's task texts are made in Node only
  on<{ projectId: string; now: number }>("serverGroups", ({ projectId, now }) => {
    const view = seams.view ? seams.view(projectId, now) : buildStructureView(projectId, now, { sqlite: seams.sqlite })
    return { value: [...serverGroupsOf(view)].map(([endpoint, g]) => ({ endpoint, key: g.key, part: g.part, spec: g.spec })) }
  })
  on<{ projectId: string }>("orchestratorChat", async ({ projectId }) => {
    if (seams.orchestratorChat) return { value: seams.orchestratorChat(projectId) }
    const { findActiveProjectChat } = await import("../project-orchestrator/repository")
    return { value: findActiveProjectChat(projectId)?.id ?? null }
  })
  on<{ chatId: string; key: string }>("taskByKey", async ({ chatId, key }) => {
    if (seams.taskByKey) return { value: seams.taskByKey(chatId, key) }
    const { getTaskByIdempotencyKey } = await import("../project-orchestrator/repository")
    const t = getTaskByIdempotencyKey(chatId, key)
    return { value: t ? { id: t.id, taskChatId: t.taskChatId, title: t.title, status: t.status } : null }
  })
  on<{ projectId: string; spec: DesignTaskSpec }>("createTask", async ({ projectId, spec }) => {
    if (seams.createTask) return { value: await seams.createTask(projectId, spec) }
    const { defaultCreateTask } = await import("./pipeline/build")
    return { value: await defaultCreateTask(projectId, spec) }
  })
  on<{ projectId: string; spec: BuildTaskSpec }>("createServerTask", async ({ projectId, spec }) => {
    const server = seams.server ? await seams.server(projectId) : (await import("../structure/plan-build-default")).defaultBuildDeps(projectId)
    const made = await server!.createTask(spec)
    if (made.created) server!.start(made.taskId)
    return { value: made }
  })
  on<{ projectPath: string; paths: string[] }>("commit", async ({ projectPath, paths }) => {
    const held = await commitGenerated(projectPath, paths)
    return { value: { held: held ? [...held] : null } }
  })

  const assets = (): ShotAssets => (seams.assets ? seams.assets() : getAssetStore())
  on<{ kind: string; ownerType: string; ownerId: string; name: string; mime: string }>("assetCreate", (input, data) => {
    // the frame reader's buffer is shared; the store gets its own copy
    const made = assets().createFromBufferSync({ ...input, data: Buffer.from(data) })
    return { value: { id: made.id, size: made.size, sha256: made.sha256 } }
  })
  on<{ id: string }>("assetExists", ({ id }) => ({ value: { exists: assets().resolveFile(id) !== null } }))
  on<{ id: string }>("assetRemove", ({ id }) => { assets().remove(id) })

  on<{ width: number; height: number; timeoutMs: number }>("capture", async ({ width, height, timeoutMs }, html) => {
    const browser = findBrowser()
    if (!browser) throw new Error("no headless browser is installed on this machine")
    const { png } = await captureDetailed({
      target: { kind: "html", html: html.toString("utf8") }, width, height, fullPage: false,
      allowFile: () => false, isAllowedUrlHost: async () => false, timeoutMs,
    }, browser)
    return { body: png }
  })
}
