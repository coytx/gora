/**
 * The running instance of the service-job mechanism (service.ts) wired to the profile database, the run registry,
 * the subagent machinery and the chat transcript. `startServiceJob` is the one entry point (the tRPC procedure
 * `serviceJobs.start` calls it); `pendingServiceJobContext` is what a main-agent turn is told about ended jobs.
 */
import { randomUUID } from "node:crypto"
import { asc, eq } from "drizzle-orm"
import { chats, getDatabase, getSqlite, projects, subChats } from "../db"
import { kv } from "../db/kv"
import { tm } from "../i18n"
import { canSeeChat, OWNER_VIEWER, type Viewer } from "../project-visibility"
import { projectOrchestratorEvents } from "../project-orchestrator/runner"
import { ensureProjectChat } from "../project-orchestrator/repository"
import { startWithinChildLimit } from "../project-orchestrator/subagent-bridge"
import { slotKeyOf } from "../project-orchestrator/slot-key"
import { resolveChatRoot } from "../project-run-guide"
import { getRunRegistry, hashRunRequest } from "../runs/registry"
import { subagentActivityRegistry } from "../subagents/activity-registry"
import { SubChatMessageRevisionConflictError, transcriptsSync } from "../transcripts/store"
import type { ServiceJobNote, StartServiceJobInput, StartServiceJobResult } from "../../../shared/service-jobs"
import { createServiceJobs, replaceNoteInMessages, type ServiceJobDeps, type ServiceJobs } from "./service"

export { createServiceJobs } from "./service"
export type { ServiceJobDeps, ServiceJobs } from "./service"

// i18n-ignore: text sent to the AI model
const HELPER_PREAMBLE = (kind: string) =>
  `You are a background helper of Gora doing the service job "${kind}" for this project. The owner did not write the request below: Gora did, on the owner's behalf, and the main chat is free meanwhile. Do the job with your tools in the project folder, then stop. You cannot ask the owner questions: make the most reasonable choice and say so. Finish with ONE short paragraph that says what you changed or found; it is shown to the owner and passed to the main agent.`

/** Who asks: the viewer decides visibility; `assertFolder` is the device-scope check of the helper's folder. */
export interface ServiceJobCaller {
  viewer: Viewer
  assertFolder?: (folder: string) => void
}

function readChat(chatId: string, caller: ServiceJobCaller) {
  const viewer = caller.viewer
  const db = getDatabase()
  const chat = db.select({ id: chats.id, projectId: chats.projectId, kind: chats.kind, documentSpaceId: chats.documentSpaceId }).from(chats).where(eq(chats.id, chatId)).get()
  if (!chat) return null
  const subChat = db.select({ id: subChats.id, mode: subChats.mode, provider: subChats.provider, model: subChats.model }).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(asc(subChats.createdAt)).get()
  const project = chat.projectId ? db.select({ id: projects.id }).from(projects).where(eq(projects.id, chat.projectId)).get() : undefined
  const folder = resolveChatRoot(chatId)
  if (folder) caller.assertFolder?.(folder)
  return {
    chatId,
    hasProject: !!project && chat.kind !== "hub" && !chat.documentSpaceId,
    visible: canSeeChat(viewer, chatId, db),
    subChatId: subChat?.id ?? null,
    planMode: subChat?.mode === "plan",
    folder,
    engine: subChat?.provider ? { provider: subChat.provider, model: subChat.model } : null,
  }
}

/** Replaces the data and the stored text of the note; a concurrent turn append only costs a retry. The revision moves, so open clients pull it. */
function patchNoteInTranscript(subChatId: string, noteId: string, note: ServiceJobNote, text: string): boolean {
  const sqlite = getSqlite()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const state = transcriptsSync(sqlite).read(subChatId)
      const messages = replaceNoteInMessages(state.messages, noteId, note, text)
      if (!messages) return false
      transcriptsSync(sqlite).replaceCas({ subChatId, expectedRevision: state.revision, messages })
      return true
    } catch (error) {
      if (!(error instanceof SubChatMessageRevisionConflictError)) {
        console.warn("[service-jobs] note not updated:", error instanceof Error ? error.message : error)
        return false
      }
    }
  }
  return false
}

const deps: ServiceJobDeps = {
  chat: (chatId, caller) => readChat(chatId, (caller as ServiceJobCaller | undefined) ?? { viewer: OWNER_VIEWER }),
  chatOfProject: (projectId) => {
    try { return ensureProjectChat(projectId).chat.id } catch { return null }
  },
  selection: async (parent) => {
    const { resolveManagedSubagentSelection } = await import("../subagents/selection")
    // The Settings default for subagents (limit-aware: a stopped provider is replaced by the next usable one);
    // without one the helper runs on the engine of the main chat, as a Task child does.
    return resolveManagedSubagentSelection({ explicit: {}, parent: parent ? { provider: parent.provider, model: parent.model ?? undefined } : null })
  },
  startRun: async (args) => {
    const { startSubagentRun } = await import("../trpc/routers/subagents")
    const registry = getRunRegistry()
    const selection = args.selection as Parameters<typeof startSubagentRun>[0]["selection"] & { provider: string }
    const requested = { description: args.title, serviceJobKind: args.kind }
    const started = await startWithinChildLimit(
      registry,
      // No parent turn: the helper counts against its engine and the server, not against a parent's children.
      `service-job:${args.chatId}`,
      { mayWait: false, assertParent: () => {}, engine: { provider: selection.provider, key: slotKeyOf(selection.provider) }, childId: (value) => value.runId },
      () => startSubagentRun(
        {
          runId: args.runId,
          clientMessageId: `service-job:${args.runId}`,
          requestHash: hashRunRequest({ serviceJob: args.kind, chatId: args.chatId, runId: args.runId }),
          requestedSelection: requested,
          selection,
          provider: selection.provider as never,
          model: selection.model,
          ...(selection.effort ? { effort: selection.effort } : {}),
          prompt: `${HELPER_PREAMBLE(args.kind)}\n\n${args.prompt}`,
          cwd: args.cwd,
          mode: "agent",
          agentName: args.kind,
          serviceJob: { kind: args.kind, title: args.title },
        },
        { subChatId: args.subChatId, chatId: args.chatId },
      ),
    )
    return { runId: started.runId }
  },
  run: (runId) => {
    const record = getRunRegistry().get(runId)
    return record ? { status: record.status, errorText: record.errorText ?? null } : null
  },
  whenFinished: async (runId) => {
    const record = await getRunRegistry().whenFinished(runId)
    return { status: record.status, errorText: record.errorText ?? null }
  },
  resultText: (runId) => {
    const text = subagentActivityRegistry.get(runId)?.events.findLast((event) => event.type === "text-delta")
    return text && text.type === "text-delta" && text.text.trim() ? text.text.trim() : null
  },
  appendNote: (subChatId, message) => {
    try {
      return transcriptsSync(getSqlite()).append({ subChatId, messages: [message], returnMessages: false }).appended > 0
    } catch (error) {
      console.warn("[service-jobs] note not written:", error instanceof Error ? error.message : error)
      return false
    }
  },
  patchNote: patchNoteInTranscript,
  store: {
    get: <T>(key: string) => kv.getJson<T>(key),
    set: (key, value) => (value === null ? kv.remove(key) : kv.setJson(key, value)),
  },
  newId: randomUUID,
  // The channel headless task runs use: open clients list the sub-chat as live (`headlessRuns`) and mirror its transcript.
  changed: (chatId, subChatId, active) => projectOrchestratorEvents.emit("event", { type: "run-changed", chatId, subChatId, active }),
  log: (message, error) => console.warn(`[service-jobs] ${message}`, error instanceof Error ? error.message : (error ?? "")),
}

let instance: ServiceJobs | null = null
function jobs(): ServiceJobs {
  instance ??= createServiceJobs(deps, () => ({
    "chat-not-found": tm("srvMisc.serviceJobs.chatNotFound"),
    "no-project": tm("srvMisc.serviceJobs.noProject"),
    private: tm("srvMisc.serviceJobs.private"),
    "plan-mode": tm("srvMisc.serviceJobs.planMode"),
    "no-folder": tm("srvMisc.serviceJobs.noFolder"),
    "no-engine": tm("srvMisc.serviceJobs.noEngine", { detail: "" }),
    busy: tm("srvMisc.serviceJobs.busy"),
    noEngine: (detail) => tm("srvMisc.serviceJobs.noEngine", { detail }),
  }))
  return instance
}

/** Hands `input.prompt` to a background helper of the chat; a running job of the same chat and kind is returned instead. */
export function startServiceJob(input: StartServiceJobInput, caller: ServiceJobCaller = { viewer: OWNER_VIEWER }): Promise<StartServiceJobResult> {
  return jobs().start(input, caller)
}

/** What the main agent of `chatId` is told on its next turn about jobs that ended meanwhile; null when nothing. */
export function pendingServiceJobContext(chatId: string): { text: string; commit(): void; release(): void } | null {
  try {
    return jobs().pendingContext(chatId)
  } catch (error) {
    console.warn("[service-jobs] context not read:", error instanceof Error ? error.message : error)
    return null
  }
}

/** Sub-chats a service job is writing to now; `projectOrchestrator.headlessRuns` adds them so open clients mirror the note live. */
export function activeServiceJobSubChats(): { chatId: string; subChatId: string }[] {
  return jobs().activeSubChats()
}
