/**
 * The Студия agent wired to the running process: the real Студия service, asset store, chat files, kv and transcript.
 * Loaded lazily (a tool call, the Студия router, boot), never while an engine only asks the policy.
 */
import { readFile } from "node:fs/promises"
import { asc, eq } from "drizzle-orm"
import { chats, getDatabase, getSqlite, projects, subChats } from "../db"
import { kv } from "../db/kv"
import { STUDIO_AUDIO_INPUT_KIND, STUDIO_OWNER } from "../assets/ids"
import { getAssetStore } from "../assets/service"
import { getChatFiles } from "../chat-files"
import { ownerTimeZone } from "../life/turn-context"
import { execRunner, MEDIA_PROBE_TIMEOUT_MS, probeArgs, summarizeProbe } from "../media-process/ffmpeg"
import { getCustomProviders, getStudio, onStudioSettled } from "../studio"
import { createStudioAgent, type AgentAudioInputPort, type StudioAgent } from "../studio/agent"
import { createStudioProviderAgent, type StudioProviderAgent } from "../studio/agent-providers"
import { setStudioAgentLiveSource } from "../studio/agent-live"
import { transcriptsSync } from "../transcripts/store"
import { getAgentToolsets, toolsetSessionOf } from "./instance"

let agent: StudioAgent | null = null
let providerAgent: StudioProviderAgent | null = null
let detachProviders: (() => void) | null = null

/** The toolset that switches each kind of generation on and off. */
const STUDIO_TOOLSET_OF_KIND = { image: "studio-image", video: "studio-video", audio: "studio-audio", transcript: "studio-transcribe" } as const

/** The recording of a transcribe_audio call: read with ffprobe in place, copied into the asset store only when the job or the card is made. */
function audioInputPort(): AgentAudioInputPort {
  return {
    async probe(path) {
      try {
        const { stdout } = await execRunner("ffprobe", probeArgs(path), { timeoutMs: MEDIA_PROBE_TIMEOUT_MS })
        const summary = summarizeProbe(stdout)
        return { durationSec: summary.durationSec ?? 0, hasAudio: summary.audio !== null, hasVideo: summary.video !== null }
      } catch {
        return null
      }
    },
    store: async (path, name, mime) => ({ assetId: (await getAssetStore().createFromFile({ kind: STUDIO_AUDIO_INPUT_KIND, ownerType: STUDIO_OWNER, sourcePath: path, name, mime })).id }),
  }
}

export function getStudioAgent(): StudioAgent {
  if (agent) return agent
  const files = getChatFiles()
  agent = createStudioAgent({
    studio: getStudio(),
    assets: getAssetStore(),
    settings: getAgentToolsets(),
    audioInput: audioInputPort(),
    kv: { get: (key) => kv.get(key), set: (key, value) => (value === null ? kv.remove(key) : kv.set(key, value)) },
    chat: {
      info(chatId) {
        const db = getDatabase()
        const chat = db.select({ name: chats.name, kind: chats.kind, projectId: chats.projectId, documentSpaceId: chats.documentSpaceId }).from(chats).where(eq(chats.id, chatId)).get()
        if (!chat) return null
        const project = chat.projectId ? db.select({ name: projects.name }).from(projects).where(eq(projects.id, chat.projectId)).get() : undefined
        const sub = db.select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(asc(subChats.createdAt)).get()
        return { hub: chat.kind === "hub" || !!chat.documentSpaceId, label: chat.name || project?.name || null, subChatId: sub?.id ?? null }
      },
      locateInput: (chatId, path, options) => {
        const found = files.locate(chatId, path, options)
        return found.ok ? found : { ok: false, message: found.message }
      },
      locateOutput: (chatId, path) => files.locateOutput(chatId, path),
      base: (chatId) => files.defaultBase(chatId),
      importFile: (chatId, path) => files.importFile(chatId, path),
      readFile: (path) => readFile(path),
    },
    appendNote: (subChatId, message) => transcriptsSync(getSqlite()).append({ subChatId, messages: [message], returnMessages: false }).appended > 0,
    // The channel service jobs use: `active` lists the sub-chat in `headlessRuns`, the end makes open clients pull the note.
    changed: (chatId, subChatId, active) => {
      void import("../project-orchestrator/runner").then(({ projectOrchestratorEvents }) => projectOrchestratorEvents.emit("event", { type: "run-changed", chatId, subChatId, active })).catch(() => {})
    },
    wake: () => { void import("../push").then(({ wakeDevices }) => wakeDevices()).catch(() => {}) },
    timeZone: ownerTimeZone,
    // The owner may switch a set off after a card was raised: approving then refuses.
    allowed: (kind, chatId) => getAgentToolsets().decideGora(STUDIO_TOOLSET_OF_KIND[kind], toolsetSessionOf(chatId)),
  })
  const made = agent
  setStudioAgentLiveSource(() => made.activeSubChats())
  return agent
}

/** The agent behind studio_provider_*: proposals go to the owner's card, test calls through the studio agent's spend guard. */
export function getStudioProviderAgent(): StudioProviderAgent {
  if (providerAgent) return providerAgent
  const studioAgent = getStudioAgent()
  providerAgent = createStudioProviderAgent({
    registry: getCustomProviders(),
    chat: {
      info(chatId) {
        const db = getDatabase()
        const chat = db.select({ name: chats.name, projectId: chats.projectId }).from(chats).where(eq(chats.id, chatId)).get()
        if (!chat) return null
        const project = chat.projectId ? db.select({ name: projects.name }).from(projects).where(eq(projects.id, chat.projectId)).get() : undefined
        const sub = db.select({ id: subChats.id }).from(subChats).where(eq(subChats.chatId, chatId)).orderBy(asc(subChats.createdAt)).get()
        return { label: chat.name || project?.name || null, subChatId: sub?.id ?? null }
      },
    },
    kv: { get: (key) => kv.get(key), set: (key, value) => (value === null ? kv.remove(key) : kv.set(key, value)) },
    spend: { guardTest: (estimate, ledgerId) => studioAgent.guardTest(estimate, ledgerId) },
  })
  return providerAgent
}

let started = false
let sweep: ReturnType<typeof setInterval> | null = null

/** Boot (server): results of jobs that ended while nobody listened are posted, and a finished job posts its note from now on. */
export function startStudioAgent(): void {
  if (started) return
  started = true
  const studioAgent = getStudioAgent()
  onStudioSettled((id) => studioAgent.onSettled(id))
  // The owner's answer to a provider card reaches the agent that proposed it.
  detachProviders = getStudioProviderAgent().attach()
  void studioAgent.reconcile().catch((error) => console.warn("[studio-agent] reconcile failed:", error instanceof Error ? error.message : error))
  // Requests nobody answered expire after 24 h; the agent is told even when no card is open.
  sweep = setInterval(() => { try { studioAgent.sweep() } catch { /* the next tick tries again */ } }, 10 * 60_000)
  sweep.unref?.()
}

export function stopStudioAgent(): void {
  if (sweep) clearInterval(sweep)
  sweep = null
  detachProviders?.()
  detachProviders = null
  started = false
}
