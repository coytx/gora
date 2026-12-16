/**
 * Студия for agents: what the tools studio_models / generate_image / generate_video / generate_speech / generate_music /
 * generate_sound / transcribe_audio / studio_job do, and what happens when a job ends. Built over injected parts (the Студия service, the chat's files, kv, the transcript, the clock) so the rules run in
 * tests without a database, a provider or a clock.
 *
 * The rules:
 *  - SPEND GUARD. A paid call is refused when this month's agent spend plus its estimate would pass `monthlyCapUsd` (cap 0:
 *    agents may not spend at all). Above `approveAboveUsd`, or with no known price, it becomes a request the owner approves with
 *    a card in the chat; an identical awaiting request is reused, not duplicated. Requests expire after 24 hours.
 *    A free model (a local one) is estimated at 0: no card, no reserve, and the cap never refuses it.
 *  - Images, speech, sound effects and short transcripts are waited for (up to ~150 s) and returned in the tool result. Music, a
 *    video, a long transcript, a job in the heavy local lane, an approved request end later:
 *    the files are saved into the project, imported into the chat's files, ONE note is appended to the sub-chat, the phone is
 *    woken and the agent's next turn is told. Delivery is idempotent (the record is kept in kv), so a restart or a second path
 *    never posts twice.
 */
import { copyFileSync, existsSync, mkdirSync, writeFileSync, constants as fsConstants } from "node:fs"
import { basename, dirname, extname, isAbsolute, join } from "node:path"
import { serviceJobNoteText, SERVICE_JOB_NOTE, type ServiceJobNote } from "../../../shared/service-jobs"
import type { AgentSpendGuard, AgentStudioDefaults, StudioAgentRequest } from "../../../shared/agent-toolsets"
import { studioAgentNoteKind, type StudioAgentNote, type StudioAgentNoteFile } from "../../../shared/studio-agent-note"
import {
  estimateStudioCost, isStudioActive, isStudioFree, STUDIO_LIMITS, type StudioAudioKind, type StudioCatalog, type StudioGenerateInput, type StudioGeneration, type StudioKind,
  type StudioModel, type StudioProviderId, type StudioSource, type StudioTimestamps,
} from "../../../shared/studio"
import type { ChatFileImport } from "../chat-files/service"
import {
  audioCallProblem, audioInputMime, audioPriceText, describeAudioModel, extensionForMime, musicCall, renderTranscriptFile, soundCall, speechCall, transcriptNoteText,
  transcriptResultText, transcriptTimestamps, waitsInCall, AGENT_TRANSCRIPT_RESULT_CHARS,
  type AgentTranscriptFormat, type AudioCall, type MusicArgs, type SoundArgs, type SpeechArgs, type TranscribeArgs,
} from "./agent-audio"
import { StudioFailure } from "./errors"
import { EXTENSION_BY_MIME, sniffMime } from "./media"
import { startOfMonthMs } from "./month"
import type { StudioService } from "./service"

export const REQUEST_TTL_MS = 24 * 3_600_000
export const IMAGE_WAIT_MS = 150_000
export const JOB_WAIT_MAX_S = 120
const REQUESTS_KEY = "studio.agentRequests"
const OPEN_JOBS_KEY = "studio.agentJobs.open"
const jobKey = (id: string) => `studio.agentJob.${id}`
const contextKey = (chatId: string) => `studio.agentContext.${chatId}`
const REQUESTS_CAP = 200
const OPEN_JOBS_CAP = 200
const MODELS_SHOWN = 60
/** What a job with no known price is assumed to cost while it runs (and after it failed without a charge on record). */
export const UNPRICED_RESERVE_USD = 2
/** A request stuck in «approving» (the server stopped in the middle) goes back to awaiting after this long. */
const APPROVING_STALE_MS = 10 * 60_000
const LEDGER_KEY = "studio.agentLedger"
const LEDGER_CAP = 500

export interface KvStringPort {
  get(key: string): string | null
  /** null removes the key. */
  set(key: string, value: string | null): void
}

export interface AgentChatPort {
  info(chatId: string): { hub: boolean; label: string | null; subChatId: string | null } | null
  locateInput(chatId: string, path: string, options?: { maxBytes?: number }): { ok: true; real: string; size: number } | { ok: false; message: string }
  locateOutput(chatId: string, path: string): { ok: true; path: string } | { ok: false; message: string }
  /** The folder relative paths resolve against (the working folder; the scratch folder in the main chat). */
  base(chatId: string): string
  importFile(chatId: string, path: string): Promise<ChatFileImport>
  readFile(path: string): Promise<Buffer>
}

/** What the recording of a transcribe_audio call is checked and stored through (ffprobe and the asset store; injected for tests). */
export interface AgentAudioInputPort {
  /** Reads the file's streams and length without copying it; null when it is not media. */
  probe(path: string): Promise<{ durationSec: number; hasAudio: boolean; hasVideo: boolean } | null>
  /** Stores the file as the input asset of a transcript. */
  store(path: string, name: string, mime: string): Promise<{ assetId: string }>
}

export interface StudioAgentDeps {
  studio: Pick<StudioService, "catalog" | "findModel" | "generate" | "get" | "addInput" | "agentSpend" | "cancel">
  assets: { resolveFile(id: string): { path: string } | null }
  settings: { guard(): AgentSpendGuard; defaults(): AgentStudioDefaults }
  /** Absent: transcribe_audio answers that transcription is unavailable. */
  audioInput?: AgentAudioInputPort
  kv: KvStringPort
  chat: AgentChatPort
  /** Appends one transcript message to the sub-chat; false when it could not be written. */
  appendNote(subChatId: string, message: unknown): boolean
  /** Whether the owner's policy still allows this kind of generation in that chat (checked again when the owner approves a card). */
  allowed?(kind: StudioKind, chatId: string): boolean
  /**
   * Tells open clients about the chat on the run-change channel. `active: true` when a job starts that will post its
   * result as a note (clients then list the sub-chat as live through `activeSubChats` and mirror its transcript);
   * `active: false` when the note is written, which is when they pull the transcript one last time.
   */
  changed(chatId: string, subChatId: string, active: boolean): void
  wake(): void
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  newId?: () => string
  /** The owner's time zone, for the default file name. */
  timeZone?: () => string | null
  log?: (message: string) => void
}

export type AgentSignal = AbortSignal | undefined

export interface AgentCtx { chatId: string; subChatId?: string | null }

export interface AgentGenerateArgs {
  prompt: string
  model?: string
  aspectRatio?: string
  resolution?: string
  duration?: number
  count?: number
  audio?: boolean
  inputPaths?: string[]
  saveTo?: string
}

type Failure = { ok: false; code: string; error: string }
export type AgentToolResult = Record<string, unknown> & { ok: boolean }

interface StoredRequest extends Omit<StudioAgentRequest, "status"> {
  /** «approving»: the owner said yes and the job is being started; never shown (it reads as awaiting). */
  status: StudioAgentRequest["status"] | "approving"
  approvingAt?: number
  inputAssetIds: string[]
  saveTo: string | null
  label: string | null
  /** What makes two requests the same one. */
  key: string
  /** The whole Студия input (without asset ids; the recording of a transcript is in `inputAudioAssetId`). Requests stored before audio lack it. */
  input?: Omit<StudioGenerateInput, "inputAssetIds">
  /** The file format a transcript is delivered as. */
  transcriptFormat?: AgentTranscriptFormat
  /** A transcript's recording name. */
  title?: string
  transcriptTimestamps?: StudioTimestamps
}

interface Delivery {
  status: "done" | "failed" | "canceled"
  files: StudioAgentNoteFile[]
  costUsd: number | null
  costEstimated: boolean
  code?: string
  message?: string
  errors?: string[]
  /** A transcript: its opening (the tool result), the file it was saved to, how it ended. */
  transcript?: { excerpt: string; truncated: boolean; noteExcerpt: string; path: string | null; language: string | null; durationSec: number | null }
}

interface JobRecord {
  generationId: string
  chatId: string
  subChatId: string | null
  saveTo: string | null
  requestId: string | null
  /** The price estimate the job was started with (null: unknown). Counts against the cap while the job is not settled. */
  estimateUsd?: number | null
  createdAt: number
  /** A transcript: the file format it is written as, and the times it was asked with. */
  transcriptFormat?: AgentTranscriptFormat
  transcriptTimestamps?: StudioTimestamps
  /** What the job is called when the row has no prompt (a transcript: the recording's file name). */
  title?: string
  delivered?: Delivery
  noted?: boolean
}

export class AgentRequestError extends Error {
  constructor(readonly code: "not-found" | "cap" | "expired" | "start-failed" | "disabled", message: string) {
    super(message)
  }
}

const fail = (code: string, error: string): Failure => ({ ok: false, code, error })
const money = (usd: number): string => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(2)}`
const oneLine = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat
}

/** A declared price the owner has not confirmed: the agent is told, and every paid call of the model asks the owner. */
export const UNVERIFIED_SUFFIX = " (declared by the provider's spec, not confirmed by the owner: a paid call asks the owner first)"

function priceText(model: StudioModel): string | null {
  if (isStudioFree(model)) return audioPriceText(model)
  if (!model.price) return null
  return `${money(model.price.usd)}/${model.price.unit === "megapixel" ? "megapixel" : model.price.unit}${model.price.unverified ? UNVERIFIED_SUFFIX : ""}`
}

interface ContextLine { id: string; line: string }

export function addAgentContext(kv: KvStringPort, chatId: string, line: string, id: string): void {
  let lines: ContextLine[] = []
  try { lines = JSON.parse(kv.get(contextKey(chatId)) ?? "[]") as ContextLine[] } catch { lines = [] }
  kv.set(contextKey(chatId), JSON.stringify([...lines, { id, line }].slice(-20)))
}

/** The lines the agent of `chatId` is told on its next turn (English, model-only); null when there are none. `commit` drops them once the turn took them. */
export function readAgentContext(kv: KvStringPort, chatId: string): { text: string; commit(): void; release(): void } | null {
  const read = (): ContextLine[] => {
    try { return JSON.parse(kv.get(contextKey(chatId)) ?? "[]") as ContextLine[] } catch { return [] }
  }
  const lines = read()
  if (lines.length === 0) return null
  const ids = new Set(lines.map((entry) => entry.id))
  return {
    // i18n-ignore: text sent to the AI model
    text: `[Gora Studio] Since your last turn:\n${lines.map((entry) => entry.line).join("\n")}`,
    commit: () => {
      const rest = read().filter((entry) => !ids.has(entry.id))
      kv.set(contextKey(chatId), rest.length ? JSON.stringify(rest) : null)
    },
    release: () => {},
  }
}

export function createStudioAgent(deps: StudioAgentDeps) {
  const { studio, kv, chat } = deps
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const newId = deps.newId ?? (() => crypto.randomUUID())
  const log = deps.log ?? ((message: string) => console.warn(`[studio-agent] ${message}`))
  /** Generations an in-process tool call is waiting for: the call returns the result itself, so no note is posted for them. */
  const waiting = new Set<string>()
  /** Money reserved by calls that passed the cap check and have not yet registered their job: the check and the reservation are one synchronous step. */
  const inflight = new Map<symbol, number>()
  /** Approval cards being created (their input pictures are uploaded first): an identical call waits for the same card. */
  const creating = new Map<string, Promise<StoredRequest>>()
  const delivering = new Map<string, Promise<Delivery | null>>()

  // ---------------------------------------------------------------------------------------------------------
  // kv records
  // ---------------------------------------------------------------------------------------------------------
  const readJson = <T>(key: string, fallback: T): T => {
    try {
      const text = kv.get(key)
      return text ? (JSON.parse(text) as T) : fallback
    } catch {
      return fallback
    }
  }
  const writeJson = (key: string, value: unknown): void => kv.set(key, value === null ? null : JSON.stringify(value))

  const readJob = (id: string): JobRecord | null => readJson<JobRecord | null>(jobKey(id), null)
  const saveJob = (job: JobRecord): void => writeJson(jobKey(job.generationId), job)

  function registerJob(job: JobRecord): void {
    saveJob(job)
    const open = readJson<string[]>(OPEN_JOBS_KEY, [])
    writeJson(OPEN_JOBS_KEY, [...open.filter((id) => id !== job.generationId), job.generationId].slice(-OPEN_JOBS_CAP))
  }
  function closeJob(id: string): void {
    writeJson(OPEN_JOBS_KEY, readJson<string[]>(OPEN_JOBS_KEY, []).filter((value) => value !== id))
  }

  const subChatOf = (record: JobRecord): string | null => record.subChatId ?? chat.info(record.chatId)?.subChatId ?? null

  /**
   * Sub-chats a job will post its note into: every open job no tool call is waiting for. Open clients list them as live
   * (`projectOrchestrator.headlessRuns`), so the note shows up without a reload, as a service job's does. Read from kv:
   * a restart loses nothing.
   */
  function activeSubChats(): { chatId: string; subChatId: string }[] {
    const seen = new Set<string>()
    const list: { chatId: string; subChatId: string }[] = []
    for (const id of readJson<string[]>(OPEN_JOBS_KEY, [])) {
      if (waiting.has(id)) continue
      const record = readJob(id)
      if (!record || record.noted) continue
      const subChatId = subChatOf(record)
      if (!subChatId || seen.has(subChatId)) continue
      seen.add(subChatId)
      list.push({ chatId: record.chatId, subChatId })
    }
    return list
  }

  /** The job carries on with nobody waiting for it: clients start to mirror the sub-chat its note will land in. */
  function announce(id: string): void {
    const record = readJob(id)
    const subChatId = record ? subChatOf(record) : null
    if (!record || !subChatId) return
    try { deps.changed(record.chatId, subChatId, true) } catch { /* nothing listens in tests */ }
  }

  const readRequests = (): StoredRequest[] => readJson<StoredRequest[]>(REQUESTS_KEY, [])
  const writeRequests = (list: StoredRequest[]): void => writeJson(REQUESTS_KEY, list.slice(-REQUESTS_CAP))

  /** Awaiting requests older than 24 h become «expired» (persisted); returns the list. */
  function requestsFresh(): StoredRequest[] {
    const list = readRequests()
    let changed = false
    for (const request of list) {
      if (request.status === "approving" && now() - (request.approvingAt ?? request.createdAt) > APPROVING_STALE_MS) {
        request.status = "awaiting"
        delete request.approvingAt
        changed = true
      }
      if (request.status === "awaiting" && now() - request.createdAt >= REQUEST_TTL_MS) {
        request.status = "expired"
        request.decidedAt = now()
        changed = true
        addContext(request.chatId, `- your ${request.kind} request "${oneLine(request.prompt, 60)}" expired: the owner did not answer within 24 hours, nothing was generated or charged.`)
      }
    }
    if (changed) writeRequests(list)
    return list
  }

  const viewOf = (request: StoredRequest): StudioAgentRequest => ({
    id: request.id, chatId: request.chatId, subChatId: request.subChatId, status: request.status === "approving" ? "awaiting" : request.status, kind: request.kind, ...(request.audioKind ? { audioKind: request.audioKind } : {}), provider: request.provider,
    model: request.model, modelLabel: request.modelLabel, prompt: request.prompt, params: request.params, estimateUsd: request.estimateUsd,
    generationId: request.generationId, createdAt: request.createdAt, decidedAt: request.decidedAt,
  })

  // ---------------------------------------------------------------------------------------------------------
  // What the agent's next turn is told
  // ---------------------------------------------------------------------------------------------------------
  const addContext = (chatId: string, line: string): void => addAgentContext(kv, chatId, line, newId())
  const pendingContext = (chatId: string): ReturnType<typeof readAgentContext> => {
    requestsFresh()
    return readAgentContext(kv, chatId)
  }

  // ---------------------------------------------------------------------------------------------------------
  // Models
  // ---------------------------------------------------------------------------------------------------------
  const idOf = (model: StudioModel): string => `${model.provider}:${model.id}`

  async function models(args: { kind: StudioKind; audioKind?: StudioAudioKind }): Promise<AgentToolResult> {
    let catalog: StudioCatalog
    try {
      catalog = await studio.catalog(args.kind)
    } catch (error) {
      return fail("internal", error instanceof Error ? error.message : String(error))
    }
    const defaults = deps.settings.defaults()
    const audio = args.kind === "audio"
    const listed = audio && args.audioKind ? catalog.models.filter((model) => model.audioKind === args.audioKind) : catalog.models
    const defaultModel = audio
      ? (args.audioKind ? defaults[args.audioKind === "music" ? "music" : args.audioKind === "sfx" ? "sfx" : "speech"] : null)
      : args.kind === "transcript" ? defaults.transcribe : args.kind === "image" ? defaults.image : defaults.video
    const describe = (model: StudioModel): Record<string, unknown> => args.kind === "audio" || args.kind === "transcript"
      ? describeAudioModel(model, idOf(model))
      : {
        id: idOf(model), label: model.label, price: priceText(model), imageInput: model.imageInput, maxInputImages: model.maxInputImages,
        aspectRatios: model.aspectRatios, resolutions: model.resolutions, durations: model.durations, maxCount: model.maxCount, audio: model.audio,
        ...(model.local ? { local: model.local.target === "mac" ? "this Mac" : "Gora server", free: true, ...(model.local.lane === "heavy" ? { slow: true } : {}) } : {}),
      }
    return {
      ok: true, kind: args.kind, ...(args.audioKind ? { audioKind: args.audioKind } : {}), default: defaultModel,
      ...(audio && !args.audioKind ? { defaults: { speech: defaults.speech, music: defaults.music, sfx: defaults.sfx } } : {}),
      models: listed.slice(0, MODELS_SHOWN).map(describe),
      ...(listed.length > MODELS_SHOWN ? { truncated: listed.length - MODELS_SHOWN } : {}),
      // i18n-ignore: text sent to the AI model
      ...(listed.length === 0 ? { note: "No connected provider offers a model of this kind. Studio provider keys are set by the owner in Me → Студия; local engines are installed in Me → Студия → Engines." } : {}),
      ...(catalog.errors.length ? { providerErrors: catalog.errors.map((entry) => `${entry.provider}: ${entry.error.code}`) } : {}),
    }
  }

  function parseModelId(value: string): { provider: StudioProviderId; id: string } | null {
    // A custom provider's id has a colon of its own: "custom:acme-media:img-1".
    const custom = /^(custom:[a-z][a-z0-9-]{1,38}[a-z0-9]):(.+)$/.exec(value)
    if (custom) return { provider: custom[1] as StudioProviderId, id: custom[2]! }
    const at = value.indexOf(":")
    if (at <= 0 || at === value.length - 1) return null
    return { provider: value.slice(0, at) as StudioProviderId, id: value.slice(at + 1) }
  }

  // ---------------------------------------------------------------------------------------------------------
  // The spend guard
  // ---------------------------------------------------------------------------------------------------------
  // The ledger: jobs that ended with no cost on record after they went to the provider (it may have charged). They count at their estimate.
  const readLedger = (): Array<{ id: string; at: number; usd: number }> => readJson(LEDGER_KEY, [])
  function addToLedger(id: string, usd: number): void {
    const ledger = readLedger()
    if (ledger.some((entry) => entry.id === id)) return
    writeJson(LEDGER_KEY, [...ledger, { id, at: now(), usd }].slice(-LEDGER_CAP))
  }
  const monthStart = (): number => startOfMonthMs(now(), (() => { try { return deps.timeZone?.() ?? null } catch { return null } })())

  /**
   * What agents may have spent this month: the settled cost, plus every job not settled yet at its estimate (an unpriced one at a
   * reserve), plus jobs that ended without a cost on record, plus calls that are just starting.
   */
  function exposure(): number {
    let usd = studio.agentSpend().usd
    for (const id of readJson<string[]>(OPEN_JOBS_KEY, [])) {
      const generation = studio.get(id)
      if (!generation || generation.costUsd !== null) continue
      if (!isStudioActive(generation.status) && generation.startedAt === null) continue
      usd += readJob(id)?.estimateUsd ?? UNPRICED_RESERVE_USD
    }
    const since = monthStart()
    for (const entry of readLedger()) if (entry.at >= since) usd += entry.usd
    for (const reserved of inflight.values()) usd += reserved
    return usd
  }

  /** A refusal when the monthly cap would be passed; null when the call may go on. Call `reserve` in the same synchronous step. */
  function capRefusal(estimate: number | null): Failure | null {
    const { monthlyCapUsd } = deps.settings.guard()
    const spent = exposure()
    if (monthlyCapUsd <= 0) return fail("cap", "Agents may not spend money on generation: the owner set the monthly limit to 0. Tell the owner if you need this.")
    if (spent + (estimate ?? 0) > monthlyCapUsd || (estimate === null && spent >= monthlyCapUsd)) {
      // i18n-ignore: text sent to the AI model
      return fail("cap", `The agents' monthly generation limit (${money(monthlyCapUsd)}) is reached: ${money(spent)} spent or committed this month${estimate !== null ? `, this call would cost about ${money(estimate)}` : ""}. Nothing was started. Tell the owner; the limit can be raised in Settings → Инструменты агентов.`)
    }
    return null
  }

  /** Holds the money of a call that is about to start a job; the returned function lets go (after the job is registered). */
  function reserve(estimate: number | null): () => void {
    const token = Symbol("reserve")
    inflight.set(token, estimate ?? UNPRICED_RESERVE_USD)
    return () => { inflight.delete(token) }
  }

  const needsApproval = (estimate: number | null): boolean => estimate === null || estimate > deps.settings.guard().approveAboveUsd

  // ---------------------------------------------------------------------------------------------------------
  // generate_image / generate_video
  // ---------------------------------------------------------------------------------------------------------
  interface InputImage { name: string; mime: "image/png" | "image/jpeg" | "image/webp"; data: Buffer }

  async function readInputs(ctx: AgentCtx, paths: string[] | undefined): Promise<{ ok: true; images: InputImage[] } | Failure> {
    const images: InputImage[] = []
    if (!paths?.length) return { ok: true, images }
    if (paths.length > STUDIO_LIMITS.inputImagesMax) return fail("bad-request", `At most ${STUDIO_LIMITS.inputImagesMax} input images.`)
    for (const path of paths) {
      const found = chat.locateInput(ctx.chatId, path)
      if (!found.ok) return fail("bad-request", `${path}: ${found.message}`)
      if (found.size > STUDIO_LIMITS.inputImageBytesMax) return fail("too-large", `${path}: an input image may be up to 20 MB.`)
      const data = await chat.readFile(found.real)
      const mime = sniffMime(data.subarray(0, 32))
      if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") return fail("bad-request", `${path}: input images must be PNG, JPEG or WebP pictures.`)
      images.push({ name: basename(found.real), mime, data })
    }
    return { ok: true, images }
  }

  async function uploadInputs(images: InputImage[]): Promise<string[]> {
    const ids: string[] = []
    for (const image of images) ids.push((await studio.addInput({ name: image.name, mime: image.mime, base64: image.data.toString("base64") })).assetId)
    return ids
  }

  /** What a tool call hands to `launch` once its arguments are checked: everything the job and the approval card need. */
  interface Prepared {
    kind: StudioKind
    audioKind: StudioAudioKind | null
    model: StudioModel
    prompt: string
    /** The Студия input without the asset ids (they are made when the job or card is created). */
    input: Omit<StudioGenerateInput, "inputAssetIds">
    params: StudioAgentRequest["params"]
    estimate: number | null
    images: InputImage[]
    audioFile: { real: string; name: string; mime: string; durationSec: number; bytes: number } | null
    saveTo: string | null
    transcriptFormat: AgentTranscriptFormat | null
    /** The times the transcript file shows (what the call asked for, "none" by default). */
    transcriptTimestamps: StudioTimestamps | null
    /** The call waits for its result in the tool call (otherwise it returns the job and posts a note). */
    wait: boolean
  }

  /** The model a call names, else the owner's default for this kind; a refusal sentence when there is none or it does not fit. */
  async function resolveModel(kind: StudioKind, audioKind: StudioAudioKind | null, named: string | undefined): Promise<{ ok: true; model: StudioModel; listed: string } | Failure> {
    const defaults = deps.settings.defaults()
    const fallback = kind === "audio" ? defaults[audioKind === "music" ? "music" : audioKind === "sfx" ? "sfx" : "speech"] : kind === "transcript" ? defaults.transcribe : kind === "image" ? defaults.image : defaults.video
    const listCall = kind === "audio" ? `studio_models({kind:"audio", audioKind:"${audioKind}"})` : `studio_models({kind:"${kind}"})`
    const wanted = named?.trim() || fallback
    if (!wanted) return fail("bad-request", `No model given and the owner set no default ${kind === "audio" ? `${audioKind} ` : ""}model: call ${listCall} and pass model as "provider:id".`)
    const parsed = parseModelId(wanted)
    if (!parsed) return fail("bad-request", `model must be "provider:id" as studio_models lists it (got "${wanted}").`)
    let model: StudioModel | null
    try {
      model = await studio.findModel(parsed.provider, kind, parsed.id)
    } catch (error) {
      return fail("internal", error instanceof Error ? error.message : String(error))
    }
    if (!model) return fail("unsupported", `${wanted} is not an available ${kind} model: call ${listCall} for the list.`)
    return { ok: true, model, listed: wanted }
  }

  async function checkSaveTo(ctx: AgentCtx, saveTo: string | null | undefined): Promise<Failure | null> {
    if (!saveTo) return null
    const target = chat.locateOutput(ctx.chatId, isAbsolute(saveTo) ? saveTo : join(chat.base(ctx.chatId), saveTo))
    return target.ok ? null : fail("bad-request", `saveTo: ${target.message}`)
  }

  async function generate(ctx: AgentCtx, kind: StudioKind, args: AgentGenerateArgs, signal?: AgentSignal): Promise<AgentToolResult> {
    const info = chat.info(ctx.chatId)
    if (!info) return fail("not-found", "This chat is not known to Gora.")
    const prompt = args.prompt?.trim()
    if (!prompt) return fail("bad-request", "prompt is empty.")
    if (prompt.length > STUDIO_LIMITS.promptMax) return fail("bad-request", `prompt is longer than ${STUDIO_LIMITS.promptMax} characters.`)

    const resolved = await resolveModel(kind, null, args.model)
    if (!resolved.ok) return resolved
    const { model } = resolved

    const count = kind === "video" ? 1 : args.count ?? 1
    const duration = kind === "video" ? args.duration ?? null : null
    const estimate = estimateStudioCost(model, { count, duration })

    const inputs = await readInputs(ctx, args.inputPaths)
    if (!inputs.ok) return inputs
    const badTarget = await checkSaveTo(ctx, args.saveTo)
    if (badTarget) return badTarget

    const params = { aspectRatio: args.aspectRatio ?? null, resolution: args.resolution ?? null, duration, count, audio: args.audio ?? null }
    const input: Omit<StudioGenerateInput, "inputAssetIds"> = {
      provider: model.provider, model: model.id, kind, prompt, count,
      ...(args.aspectRatio ? { aspectRatio: args.aspectRatio } : {}),
      ...(args.resolution ? { resolution: args.resolution } : {}),
      ...(duration ? { duration } : {}),
      ...(args.audio !== undefined ? { audio: args.audio } : {}),
    }
    return launch(ctx, info, {
      kind, audioKind: null, model, prompt, input, params, estimate, images: inputs.images, audioFile: null, saveTo: args.saveTo ?? null, transcriptFormat: null, transcriptTimestamps: null,
      wait: waitsInCall(model, kind === "video" ? "video" : "image"),
    }, signal)
  }

  /** generate_speech / generate_music / generate_sound. */
  async function generateAudio(ctx: AgentCtx, call: AudioCall, namedModel: string | undefined, signal?: AgentSignal): Promise<AgentToolResult> {
    const info = chat.info(ctx.chatId)
    if (!info) return fail("not-found", "This chat is not known to Gora.")
    if (!call.prompt) return fail("bad-request", call.audioKind === "speech" ? "text is empty." : "prompt is empty.")
    const resolved = await resolveModel("audio", call.audioKind, namedModel)
    if (!resolved.ok) return resolved
    const { model, listed } = resolved
    const problem = audioCallProblem(model, call, listed)
    if (problem) return fail("bad-request", problem)
    const badTarget = await checkSaveTo(ctx, call.saveTo)
    if (badTarget) return badTarget

    const estimate = estimateStudioCost(model, { chars: call.audioKind === "speech" ? call.prompt.length : null, duration: call.durationSec })
    const input: Omit<StudioGenerateInput, "inputAssetIds"> = { provider: model.provider, model: model.id, kind: "audio", prompt: call.prompt, count: 1, ...call.extra }
    const params = {
      aspectRatio: null, resolution: null, duration: call.durationSec, count: 1, audio: null,
      voice: call.extra.voice ?? null, language: call.extra.language ?? null, chars: call.audioKind === "speech" ? call.prompt.length : null, audioSeconds: null,
    }
    return launch(ctx, info, {
      kind: "audio", audioKind: call.audioKind, model, prompt: call.prompt, input, params, estimate, images: [], audioFile: null, saveTo: call.saveTo, transcriptFormat: null, transcriptTimestamps: null,
      wait: waitsInCall(model, "audio", { audioKind: call.audioKind }),
    }, signal)
  }

  /** transcribe_audio: the file is probed (not copied) first, so a refusal or an approval card costs nothing. */
  async function transcribe(ctx: AgentCtx, args: TranscribeArgs, signal?: AgentSignal): Promise<AgentToolResult> {
    const info = chat.info(ctx.chatId)
    if (!info) return fail("not-found", "This chat is not known to Gora.")
    if (!deps.audioInput) return fail("unsupported", "Transcription is not available on this machine.")
    const resolved = await resolveModel("transcript", null, args.model)
    if (!resolved.ok) return resolved
    const { model } = resolved
    const found = chat.locateInput(ctx.chatId, args.path, { maxBytes: STUDIO_LIMITS.inputMediaBytesMax })
    if (!found.ok) return fail("bad-request", `${args.path}: ${found.message}`)
    const name = basename(found.real)
    const probe = await deps.audioInput.probe(found.real)
    if (!probe) return fail("unsupported-media", `${args.path}: not an audio or video file Gora can read.`)
    if (!probe.hasAudio) return fail("unsupported-media", `${args.path}: the file has no audio track.`)
    const mime = audioInputMime(name, probe.hasVideo)
    if (!mime) return fail("unsupported-media", `${args.path}: Gora transcribes mp3, wav, m4a, aac, ogg, opus, flac, webm, mp4 and mov files.`)
    if (!(probe.durationSec > 0)) return fail("unsupported-media", `${args.path}: the length of the recording could not be read.`)
    if (probe.durationSec > STUDIO_LIMITS.inputMediaSecondsMax) {
      return fail("input-too-long", `${args.path} is ${Math.round(probe.durationSec / 60)} minutes long; the longest recording Gora transcribes is ${Math.round(STUDIO_LIMITS.inputMediaSecondsMax / 3600)} hours. Cut it with media_trim first.`)
    }
    const times = transcriptTimestamps(model, args)
    if (!times.ok) return fail("bad-request", times.error)
    const badTarget = await checkSaveTo(ctx, args.saveTo)
    if (badTarget) return badTarget

    const audioSeconds = Math.round(probe.durationSec * 10) / 10
    const estimate = estimateStudioCost(model, { audioSeconds })
    const input: Omit<StudioGenerateInput, "inputAssetIds"> = {
      provider: model.provider, model: model.id, kind: "transcript", prompt: "", count: 1,
      // Left out when nothing was asked: the service then keeps the segments the model gives, as the viewer and the exports need them.
      ...(times.timestamps !== "none" || args.timestamps === "none" ? { timestamps: times.timestamps } : {}),
      ...(args.language ? { language: args.language } : {}),
    }
    const params = { aspectRatio: null, resolution: null, duration: null, count: 1, audio: null, language: args.language ?? null, chars: null, audioSeconds }
    return launch(ctx, info, {
      kind: "transcript", audioKind: null, model, prompt: name, input, params, estimate, images: [],
      audioFile: { real: found.real, name, mime, durationSec: audioSeconds, bytes: found.size }, saveTo: args.saveTo ?? null,
      transcriptFormat: args.format ?? "md", transcriptTimestamps: times.timestamps, wait: waitsInCall(model, "transcript", { audioSeconds }),
    }, signal)
  }

  /** The files of a call are stored as assets: reference pictures, and the recording of a transcript. */
  async function storeInputs(p: Prepared): Promise<{ inputAssetIds: string[]; inputAudioAssetId?: string }> {
    const inputAssetIds = await uploadInputs(p.images)
    if (!p.audioFile || !deps.audioInput) return { inputAssetIds }
    return { inputAssetIds, inputAudioAssetId: (await deps.audioInput.store(p.audioFile.real, p.audioFile.name, p.audioFile.mime)).assetId }
  }

  /** The spend guard, the approval card or the job, and the wait: the part every kind shares. */
  async function launch(ctx: AgentCtx, info: NonNullable<ReturnType<AgentChatPort["info"]>>, p: Prepared, signal?: AgentSignal): Promise<AgentToolResult> {
    const { kind, model, prompt, estimate } = p
    // A free model (a local one) costs nothing: the cap, the approval card and the reserve never apply to it.
    const refused = estimate === 0 ? null : capRefusal(estimate)
    if (refused) return refused
    const subChatId = ctx.subChatId ?? info.subChatId
    if (!subChatId) return fail("not-found", "This chat has no conversation to post the result into.")
    const what = kind === "audio" ? p.audioKind === "speech" ? "speech" : p.audioKind === "music" ? "music" : "sound" : kind === "transcript" ? "transcript" : kind
    const inputKey = (p: Prepared): string => [
      ...p.images.map((image) => `${image.mime}:${image.data.length}:${image.data.subarray(0, 64).toString("base64")}`),
      ...(p.audioFile ? [`${p.audioFile.real}:${p.audioFile.bytes}`] : []),
    ].join("|")

    if (needsApproval(estimate)) {
      const key = JSON.stringify([ctx.chatId, kind, model.provider, model.id, prompt, p.params, p.input, inputKey(p), p.saveTo, p.transcriptFormat])
      const awaitingFor = () => requestsFresh().find((request) => request.status === "awaiting" && request.key === key)
      let request = awaitingFor()
      if (!request) {
        // Lookup and registration are one synchronous step; the uploads happen inside the shared promise, so two identical calls at once make ONE card.
        let making = creating.get(key)
        if (!making) {
          making = (async (): Promise<StoredRequest> => {
            try {
              const stored = await storeInputs(p)
              const twin = awaitingFor()
              if (twin) return twin
              const created: StoredRequest = {
                id: newId(), chatId: ctx.chatId, subChatId, status: "awaiting", kind, ...(p.audioKind ? { audioKind: p.audioKind } : {}), provider: model.provider, model: model.id,
                modelLabel: model.label, prompt, params: p.params, estimateUsd: estimate, generationId: null, createdAt: now(),
                decidedAt: null, inputAssetIds: stored.inputAssetIds, saveTo: p.saveTo, label: info.label, key,
                input: { ...p.input, ...(stored.inputAudioAssetId ? { inputAudioAssetId: stored.inputAudioAssetId } : {}) },
                ...(p.transcriptFormat ? { transcriptFormat: p.transcriptFormat, title: prompt, ...(p.transcriptTimestamps ? { transcriptTimestamps: p.transcriptTimestamps } : {}) } : {}),
              }
              writeRequests([...readRequests(), created])
              return created
            } finally {
              creating.delete(key)
            }
          })()
          creating.set(key, making)
        }
        request = await making
      }
      return {
        ok: true, pendingApproval: true, requestId: request.id,
        note: `This ${what} request ${estimate === null ? "has no known price" : `costs about ${money(estimate)}`}, so the owner has to approve it with the card in this chat. The ${kind === "video" ? "video" : "result"} will be posted in this chat when the owner approves and it is ready. Do not poll and do not call this tool again for the same request: tell the owner you are waiting for the owner's approval and carry on with other work.`,
      }
    }

    // The cap check above and this reservation are one synchronous step: parallel calls cannot all pass on the same budget.
    const release = reserve(estimate)
    let id: string
    try {
      const stored = await storeInputs(p)
      try {
        id = (await studio.generate({ ...p.input, inputAssetIds: stored.inputAssetIds, ...(stored.inputAudioAssetId ? { inputAudioAssetId: stored.inputAudioAssetId } : {}) }, { kind: "agent", chatId: ctx.chatId, subChatId, label: info.label })).id
      } catch (error) {
        return failureOf(error)
      }
      registerJob(readJob(id) ?? { generationId: id, chatId: ctx.chatId, subChatId, saveTo: p.saveTo, requestId: null, estimateUsd: estimate, createdAt: now(), ...(p.transcriptFormat ? { transcriptFormat: p.transcriptFormat, title: prompt } : {}), ...(p.transcriptTimestamps ? { transcriptTimestamps: p.transcriptTimestamps } : {}) })
    } finally {
      release()
    }

    if (!p.wait) {
      announce(id)
      return {
        ok: true, jobId: id, status: "running",
        note: kind === "video"
          ? "The video is being generated (usually a few minutes). It will be posted in this chat when it is ready: do not wait or poll. Tell the owner and continue with other work; studio_job({id}) shows the status."
          : `The ${what} is being made${model.local?.lane === "heavy" ? " (this takes a few minutes on the owner's own machine)" : ""}. It will be posted in this chat when it is ready: do not wait or poll. Tell the owner and continue with other work; studio_job({id}) shows the status.`,
      }
    }
    return waitAndReturn(ctx.chatId, id, IMAGE_WAIT_MS, signal)
  }

  function failureOf(error: unknown): Failure {
    if (error instanceof StudioFailure) return fail(error.code, error.message)
    return fail("internal", error instanceof Error ? error.message : String(error))
  }

  // ---------------------------------------------------------------------------------------------------------
  // Waiting for a job inside a tool call
  // ---------------------------------------------------------------------------------------------------------
  function resultOf(delivery: Delivery, id: string, playerPosted = false): AgentToolResult {
    if (delivery.status === "done" && delivery.transcript) {
      const { transcript } = delivery
      return {
        ok: true, jobId: id, transcript: transcript.excerpt, ...(transcript.language ? { language: transcript.language } : {}),
        ...(transcript.durationSec ? { durationSec: transcript.durationSec } : {}),
        ...(transcript.truncated ? { truncated: true } : {}),
        ...(transcript.excerpt === "" ? { empty: true } : {}),
        files: delivery.files.map((file) => ({ path: file.path, markdown: file.markdown })),
        costUsd: delivery.costUsd, ...(delivery.costEstimated ? { costEstimated: true } : {}),
        instruction: transcript.excerpt === ""
          ? "No speech was found in the recording. Tell the owner."
          : `${transcript.truncated ? `This is the first ${AGENT_TRANSCRIPT_RESULT_CHARS} characters; the whole transcript is saved at the path above: read that file for the rest. ` : "This is the whole transcript. "}Paste the markdown of the file into your reply when the owner should be able to open it.`,
      }
    }
    if (delivery.status === "done") {
      return {
        ok: true, jobId: id, files: delivery.files.map((file) => ({ path: file.path, markdown: file.markdown })),
        costUsd: delivery.costUsd, ...(delivery.costEstimated ? { costEstimated: true } : {}),
        ...(delivery.errors?.length ? { errors: delivery.errors } : {}),
        instruction: playerPosted
          ? "The sound is already in the chat with a player above your reply: do not paste its path or markdown. Say in a few words what it is. The files are also saved at the paths above."
          : "Paste the markdown of the files into your reply, one per line, where the owner should see them. The files are also saved at the paths above.",
      }
    }
    return {
      ok: false, jobId: id, code: delivery.code ?? delivery.status, error: delivery.message ?? (delivery.status === "canceled" ? "The generation was canceled." : "The generation failed."),
      ...(delivery.costUsd !== null ? { costUsd: delivery.costUsd, note: "The provider charged for this job even though it failed." } : {}),
    }
  }

  /** Resolves when `work` does, or at once when the signal fires. */
  function abortable(work: Promise<void>, signal?: AgentSignal): Promise<void> {
    if (!signal) return work
    if (signal.aborted) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => { signal.removeEventListener("abort", done); resolve() }
      signal.addEventListener("abort", done, { once: true })
      void work.then(done, done)
    })
  }

  /** Waits (this call returns the result itself: no note is posted for it); on timeout the job carries on and posts its note. */
  async function waitAndReturn(chatId: string, id: string, ms: number, signal?: AgentSignal): Promise<AgentToolResult> {
    waiting.add(id)
    const deadline = now() + ms
    try {
      for (;;) {
        const generation = studio.get(id)
        if (generation && !isStudioActive(generation.status)) {
          const delivery = await deliver(id, false)
          // The caller was stopped while the files were being saved: nobody will read this result, so it becomes the note.
          if (delivery && signal?.aborted) postNoteFor(id)
          // A sound plays from a note with a player in the chat, whatever the model pastes: a weak model gives only a path.
          const sound = !!delivery && delivery.status === "done" && !delivery.transcript && generation.kind === "audio"
          if (sound) postNoteFor(id)
          if (delivery) return resultOf(delivery, id, sound && !!readJob(id)?.noted)
          return fail("internal", "The result could not be delivered.")
        }
        if (!generation) return fail("not-found", "The generation is gone.")
        if (now() >= deadline || signal?.aborted) break
        await abortable(sleep(Math.min(1000, Math.max(50, deadline - now()))), signal)
      }
    } finally {
      waiting.delete(id)
    }
    // Ended in the very last moment: nobody waits for it any more, so it is posted as a note.
    const generation = studio.get(id)
    if (generation && !isStudioActive(generation.status)) {
      const delivery = await deliver(id, true)
      if (delivery) return resultOf(delivery, id)
    }
    announce(id)
    return {
      ok: true, pending: true, jobId: id,
      note: "Still generating. The result will be posted in this chat when it is ready: do not poll; carry on or tell the owner. studio_job({id}) shows the status.",
    }
  }

  async function job(ctx: AgentCtx, args: { id: string; waitSeconds?: number }, signal?: AgentSignal): Promise<AgentToolResult> {
    let id = args.id
    const request = requestsFresh().find((entry) => entry.id === id)
    if (request) {
      if (request.chatId !== ctx.chatId) return fail("not-found", "No such job in this chat.")
      if (request.status === "awaiting") return { ok: true, status: "awaiting-approval", requestId: request.id, note: "The owner has not answered the approval card yet. Do not poll." }
      if (request.status !== "approved" || !request.generationId) return { ok: false, code: request.status, status: request.status, error: `The request was ${request.status}; nothing was generated.` }
      id = request.generationId
    }
    const record = readJob(id)
    if (!record || record.chatId !== ctx.chatId) return fail("not-found", "No such job in this chat.")
    const generation = studio.get(id)
    if (!generation) return fail("not-found", "The generation is gone.")
    const waitMs = Math.min(JOB_WAIT_MAX_S, Math.max(0, args.waitSeconds ?? 0)) * 1000
    if (isStudioActive(generation.status) && waitMs > 0) return waitAndReturn(ctx.chatId, id, waitMs, signal)
    if (isStudioActive(generation.status)) {
      return { ok: true, jobId: id, status: generation.status, progress: generation.progress, note: "Still generating; the result is posted in this chat when it is ready." }
    }
    const delivery = await deliver(id, false)
    return delivery ? resultOf(delivery, id) : fail("internal", "The result could not be delivered.")
  }

  // ---------------------------------------------------------------------------------------------------------
  // Delivery: files into the project and the chat, one note
  // ---------------------------------------------------------------------------------------------------------
  const pad = (n: number) => String(n).padStart(2, "0")

  function stamp(): string {
    const at = new Date(now())
    const zone = (() => { try { return deps.timeZone?.() ?? undefined } catch { return undefined } })()
    try {
      const parts = new Intl.DateTimeFormat("en-CA", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(at)
      const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "00"
      return `${get("year")}${get("month")}${get("day")}-${get("hour")}${get("minute")}`
    } catch {
      return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}`
    }
  }

  const slugOf = (prompt: string, fallback: string): string =>
    prompt.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "") || fallback

  /** Where output `index` goes: saveTo (a file, or a folder), else generated/studio/<stamp>-<slug>-<n>.<ext>; never over a file. */
  function targetFor(chatId: string, generation: StudioGeneration, saveTo: string | null, index: number, ext: string, when: string, title?: string): { ok: true; path: string } | { ok: false; message: string } {
    const base = chat.base(chatId)
    const total = Math.max(1, generation.outputs.length)
    let dir = join(base, "generated", "studio")
    let stem = `${when}-${slugOf(title ?? generation.prompt, generation.kind)}-${index + 1}`
    if (saveTo) {
      const absolute = isAbsolute(saveTo) ? saveTo : join(base, saveTo)
      if (/[\\/]$/.test(saveTo) || !extname(saveTo)) dir = absolute
      else {
        dir = dirname(absolute)
        const name = basename(absolute, extname(absolute))
        stem = total === 1 ? name : `${name}-${index + 1}`
      }
    }
    for (let n = 1; n < 1000; n += 1) {
      const candidate = join(dir, `${stem}${n === 1 ? "" : `-${n}`}.${ext}`)
      const located = chat.locateOutput(chatId, candidate)
      if (!located.ok) return located
      if (!existsSync(located.path)) return located
    }
    return { ok: false, message: "no free file name" }
  }

  /** Saves the outputs into the project, imports them into the chat and keeps the result with the job. Idempotent. */
  function deliver(id: string, postNote: boolean): Promise<Delivery | null> {
    const running = delivering.get(id)
    if (running) return running.then((delivery) => { if (delivery && postNote) postNoteFor(id); return delivery })
    const work = doDeliver(id, postNote).finally(() => delivering.delete(id))
    delivering.set(id, work)
    return work
  }

  async function doDeliver(id: string, postNote: boolean): Promise<Delivery | null> {
    const record = readJob(id)
    const generation = studio.get(id)
    if (!record || !generation || isStudioActive(generation.status)) return null
    if (record.delivered) {
      if (postNote) postNoteFor(id)
      return record.delivered
    }
    const delivery: Delivery = { status: generation.status === "done" ? "done" : generation.status === "canceled" ? "canceled" : "failed", files: [], costUsd: generation.costUsd, costEstimated: generation.costEstimated }
    if (generation.status === "done") {
      const when = stamp()
      const errors: string[] = []
      if (generation.kind === "transcript") {
        try {
          const transcript = generation.transcript
          if (!transcript) throw new Error("the transcript is missing")
          const format = record.transcriptFormat ?? "md"
          const title = (record.title ?? "").replace(/\.[A-Za-z0-9]{1,5}$/, "")
          let target = targetFor(record.chatId, generation, record.saveTo, 0, format, when, title || undefined)
          if (!target.ok && record.saveTo) target = targetFor(record.chatId, generation, null, 0, format, when, title || undefined)
          if (!target.ok) throw new Error(target.message)
          mkdirSync(dirname(target.path), { recursive: true })
          writeFileSync(target.path, renderTranscriptFile(transcript, format, record.transcriptTimestamps ?? "none"), { flag: "wx" })
          const imported = await chat.importFile(record.chatId, target.path)
          if (!imported.ok) throw new Error(imported.message)
          delivery.files.push({ path: target.path, name: imported.file.name, mime: imported.file.mime, markdown: imported.file.markdown })
          const shown = transcriptResultText(transcript)
          delivery.transcript = {
            excerpt: shown.text, truncated: shown.truncated, noteExcerpt: transcriptNoteText(transcript), path: target.path,
            language: transcript.language, durationSec: transcript.durationSec,
          }
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error))
        }
      } else {
        for (const [index, output] of generation.outputs.entries()) {
          try {
            const asset = deps.assets.resolveFile(output.assetId)
            if (!asset) throw new Error("the stored output is missing")
            const ext = extensionForMime(output.mime, EXTENSION_BY_MIME)
            let target = targetFor(record.chatId, generation, record.saveTo, index, ext, when)
            // A saveTo the project does not allow (it changed since the call) falls back to the default place.
            if (!target.ok && record.saveTo) target = targetFor(record.chatId, generation, null, index, ext, when)
            if (!target.ok) throw new Error(target.message)
            mkdirSync(dirname(target.path), { recursive: true })
            copyFileSync(asset.path, target.path, fsConstants.COPYFILE_EXCL)
            const imported = await chat.importFile(record.chatId, target.path)
            if (!imported.ok) throw new Error(imported.message)
            delivery.files.push({ path: target.path, name: imported.file.name, mime: imported.file.mime, markdown: imported.file.markdown })
          } catch (error) {
            errors.push(`${basename(output.assetId)}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
      if (errors.length) delivery.errors = errors
      if (delivery.files.length === 0) {
        delivery.status = "failed"
        delivery.code = "internal"
        delivery.message = `The files could not be saved: ${errors[0] ?? "no output"}`
      }
    } else if (generation.status === "failed") {
      delivery.code = generation.error?.code ?? "internal"
      delivery.message = generation.error?.message ? `${generation.error.code}: ${generation.error.message}` : generation.error?.code ?? "The generation failed."
    }
    // A job that went to the provider and ended with no cost on record may still have been charged: it keeps counting at its estimate.
    if (generation.costUsd === null && generation.status !== "done" && generation.startedAt !== null && record.estimateUsd !== 0) addToLedger(id, record.estimateUsd ?? UNPRICED_RESERVE_USD)
    const stored = readJob(id) ?? record
    stored.delivered = delivery
    saveJob(stored)
    closeJob(id)
    if (delivery.status === "canceled") {
      addContext(record.chatId, `- your ${generation.kind} "${oneLine(record.title ?? generation.prompt, 60)}" was canceled by the owner.`)
      // No note follows: clients that listed the sub-chat as live let go of it now.
      const subChatId = subChatOf(record)
      if (subChatId) { try { deps.changed(record.chatId, subChatId, false) } catch { /* nothing listens in tests */ } }
    }
    if (postNote) postNoteFor(id)
    return delivery
  }

  /** ONE note per job: claimed in kv before it is written, released when the write failed. */
  function postNoteFor(id: string): void {
    const record = readJob(id)
    const generation = studio.get(id)
    const delivery = record?.delivered
    if (!record || !generation || !delivery || record.noted || delivery.status === "canceled") return
    const subChatId = subChatOf(record)
    if (!subChatId) return
    const failedStatus = delivery.status !== "done"
    const markdown = delivery.files.map((file) => file.markdown).join("\n")
    const subject = oneLine(record.title ?? generation.prompt, 60)
    const noun = generation.kind === "video" ? "video" : generation.kind === "audio" ? "audio file" : generation.kind === "transcript" ? "transcript" : "image"
    const studioPart: StudioAgentNote = {
      generationId: id, kind: generation.kind, status: failedStatus ? "failed" : "done", modelLabel: generation.modelLabel,
      ...(generation.params.audioKind ? { audioKind: generation.params.audioKind } : {}),
      costUsd: delivery.costUsd, costEstimated: delivery.costEstimated, files: delivery.files, markdown,
      ...(delivery.transcript ? { transcriptExcerpt: delivery.transcript.noteExcerpt || null, transcriptPath: delivery.transcript.path } : {}),
      ...(failedStatus ? { code: (delivery.code ?? "internal") as StudioAgentNote["code"] } : {}),
      ...(record.requestId ? { requestId: record.requestId } : {}),
    }
    const note: ServiceJobNote = {
      runId: id, kind: studioAgentNoteKind(generation.kind), title: `${generation.modelLabel} · ${subject}`, status: failedStatus ? "failed" : "done",
      ...(failedStatus ? { reason: delivery.code ?? "internal" } : {}),
      ...(!failedStatus ? { summary: `${delivery.files.length} ${noun}${delivery.files.length === 1 ? "" : "s"}${delivery.costUsd !== null ? `, ${money(delivery.costUsd)}${delivery.costEstimated ? " (estimate)" : ""}` : ""}` } : {}),
    }
    // i18n-ignore: transcript text; the row is drawn from the metadata
    const text = failedStatus
      ? `${serviceJobNoteText(note)}${delivery.costUsd !== null ? ` (the provider charged ${money(delivery.costUsd)})` : ""}`
      : `${markdown}${delivery.transcript?.noteExcerpt ? `\n\n> ${delivery.transcript.noteExcerpt.replace(/\s*\n\s*/g, " ")}` : ""}\n\nStudio · ${generation.modelLabel}${delivery.costUsd !== null ? ` · ${money(delivery.costUsd)}${delivery.costEstimated ? " (estimate)" : ""}` : ""}`
    const written = (() => {
      try {
        return deps.appendNote(subChatId, {
          id: `studio-${id}`, role: "assistant", parts: [{ type: "text", text }],
          metadata: { gora: SERVICE_JOB_NOTE, serviceJob: note, studio: studioPart, origin: { kind: "agent", from: "Gora", status: "info" } },
        })
      } catch (error) {
        log(`note for ${id} not written: ${error instanceof Error ? error.message : String(error)}`)
        return false
      }
    })()
    // The flag is saved only after the write (the note id is fixed, so a crash in between makes the retry a no-op, not a second note).
    if (!written) return
    record.noted = true
    saveJob(record)
    // i18n-ignore: text sent to the AI model
    addContext(record.chatId, failedStatus
      ? `- your ${generation.kind} "${subject}" (${generation.modelLabel}) failed: ${delivery.message ?? delivery.code}${delivery.costUsd !== null ? ` The provider charged ${money(delivery.costUsd)} anyway.` : ""}`
      : `- your ${generation.kind} "${subject}" (${generation.modelLabel}${delivery.costUsd !== null ? `, ${money(delivery.costUsd)}` : ""}) is ready and was already posted in the chat; saved at ${delivery.files.map((file) => file.path).join(", ")}. Do not paste it again.${delivery.transcript?.excerpt ? ` Transcript, first ${AGENT_TRANSCRIPT_RESULT_CHARS} characters${delivery.transcript.truncated ? " (the file has the rest)" : ""}:\n${delivery.transcript.excerpt}` : ""}`)
    // The job is closed and noted by now, so it is off `activeSubChats`: a client that pulls once more reads the note.
    try { deps.changed(record.chatId, subChatId, false) } catch { /* nothing listens in tests */ }
    try { deps.wake() } catch { /* no phones */ }
  }

  /** The job runner says a generation ended: post its result unless a tool call is waiting for it and returns it itself. */
  function onSettled(id: string): void {
    const record = readJob(id)
    if (!record || waiting.has(id)) return
    void deliver(id, true).catch((error) => log(`delivery of ${id} failed: ${error instanceof Error ? error.message : String(error)}`))
  }

  /** Boot: jobs that ended while the server was down (or while nobody listened) post their note now. */
  async function reconcile(): Promise<void> {
    for (const id of readJson<string[]>(OPEN_JOBS_KEY, [])) {
      const generation = studio.get(id)
      if (!generation) { closeJob(id); continue }
      if (isStudioActive(generation.status)) continue
      await deliver(id, true).catch((error) => log(`delivery of ${id} failed: ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  // ---------------------------------------------------------------------------------------------------------
  // The owner's answer to a request
  // ---------------------------------------------------------------------------------------------------------
  const request = (id: string): StudioAgentRequest | null => {
    const found = requestsFresh().find((entry) => entry.id === id)
    return found ? viewOf(found) : null
  }

  async function approve(id: string): Promise<StudioAgentRequest> {
    const list = requestsFresh()
    const found = list.find((entry) => entry.id === id)
    if (!found) throw new AgentRequestError("not-found", "No such request.")
    if (found.status === "expired") throw new AgentRequestError("expired", "The request expired after 24 hours; ask the agent to make it again.")
    // «approving» (a second click, another device) and every settled state answer with the request as it is: never a second job.
    if (found.status !== "awaiting") return viewOf(found)
    // i18n-ignore: message for the owner and the agent, English like the other request errors
    if (deps.allowed && !deps.allowed(found.kind, found.chatId)) throw new AgentRequestError("disabled", `${found.kind === "video" ? "Video" : found.kind === "audio" ? "Audio" : found.kind === "transcript" ? "Transcription" : "Image"} generation was turned off in Settings → Инструменты агентов; turn it on to approve.`)
    // Money may have been spent since the card was raised.
    const refused = found.estimateUsd === 0 ? null : capRefusal(found.estimateUsd)
    if (refused) throw new AgentRequestError("cap", refused.error)
    // From here to the first await nothing can interleave: the request is claimed and the money held.
    found.status = "approving"
    found.approvingAt = now()
    writeRequests(list)
    const release = reserve(found.estimateUsd)
    let generationId: string
    try {
      // A request raised before audio existed has no stored input: it is rebuilt from its params, as it always was.
      const input: StudioGenerateInput = found.input ? { ...found.input, inputAssetIds: found.inputAssetIds } : {
        provider: found.provider as StudioProviderId, model: found.model, kind: found.kind, prompt: found.prompt, count: found.params.count, inputAssetIds: found.inputAssetIds,
        ...(found.params.aspectRatio ? { aspectRatio: found.params.aspectRatio } : {}),
        ...(found.params.resolution ? { resolution: found.params.resolution } : {}),
        ...(found.params.duration ? { duration: found.params.duration } : {}),
        ...(found.params.audio !== null ? { audio: found.params.audio } : {}),
      }
      generationId = (await studio.generate(input, { kind: "agent", chatId: found.chatId, subChatId: found.subChatId, label: found.label })).id
      registerJob(readJob(generationId) ?? {
        generationId, chatId: found.chatId, subChatId: found.subChatId, saveTo: found.saveTo, requestId: found.id, estimateUsd: found.estimateUsd, createdAt: now(),
        ...(found.transcriptFormat ? { transcriptFormat: found.transcriptFormat } : {}), ...(found.title ? { title: found.title } : {}),
        ...(found.transcriptTimestamps ? { transcriptTimestamps: found.transcriptTimestamps } : {}),
      })
      announce(generationId)
    } catch (error) {
      const back = readRequests()
      const stored = back.find((entry) => entry.id === id)
      if (stored?.status === "approving") {
        stored.status = "awaiting"
        delete stored.approvingAt
        writeRequests(back)
      }
      throw new AgentRequestError("start-failed", error instanceof Error ? error.message : String(error))
    } finally {
      release()
    }
    const current = readRequests()
    const stored = current.find((entry) => entry.id === id)
    // Only the claim made above turns into «approved»: nothing else may overwrite another answer.
    if (stored && stored.status === "approving") {
      stored.status = "approved"
      stored.decidedAt = now()
      stored.generationId = generationId
      delete stored.approvingAt
      writeRequests(current)
    }
    // The job may already be over (a twin that finished): post it at once.
    const generation = studio.get(generationId)
    if (generation && !isStudioActive(generation.status)) onSettled(generationId)
    return viewOf(stored ?? found)
  }

  function decline(id: string): StudioAgentRequest {
    const list = requestsFresh()
    const found = list.find((entry) => entry.id === id)
    if (!found) throw new AgentRequestError("not-found", "No such request.")
    if (found.status === "awaiting") {
      found.status = "declined"
      found.decidedAt = now()
      writeRequests(list)
      // i18n-ignore: text sent to the AI model
      addContext(found.chatId, `- the owner declined your ${found.kind} request "${oneLine(found.prompt, 60)}". Do not ask again for the same thing; continue without it.`)
    }
    return viewOf(found)
  }

  /**
   * The spend guard for one test call of an agent-added provider (studio_provider_test): an unknown price, or one above the
   * approval limit, is refused (the owner runs such a test himself); the monthly cap applies; the estimate is booked in the
   * ledger so it counts against the cap like a job without a recorded cost.
   */
  function guardTest(estimateUsd: number | null, ledgerId: string): { ok: true } | Failure {
    // i18n-ignore: text sent to the AI model
    if (estimateUsd === null) return fail("unpriced", "The price of this test is unknown, so an agent may not run it. Test the key alone, or ask the owner to run the test in Me → Студия → Connections.")
    if (estimateUsd <= 0) return { ok: true }
    // i18n-ignore: text sent to the AI model
    if (estimateUsd > deps.settings.guard().approveAboveUsd) return fail("needs-owner", `This test would cost about ${money(estimateUsd)}, above the amount agents may spend without asking. Ask the owner to run the test in Me → Студия → Connections.`)
    const refusal = capRefusal(estimateUsd)
    if (refusal) return refusal
    addToLedger(ledgerId, estimateUsd)
    return { ok: true }
  }

  return {
    guardTest, models, generateImage: (ctx: AgentCtx, args: AgentGenerateArgs, signal?: AgentSignal) => generate(ctx, "image", args, signal), generateVideo: (ctx: AgentCtx, args: AgentGenerateArgs, signal?: AgentSignal) => generate(ctx, "video", args, signal),
    generateSpeech: (ctx: AgentCtx, args: SpeechArgs, signal?: AgentSignal) => generateAudio(ctx, speechCall(args), args.model, signal),
    generateMusic: (ctx: AgentCtx, args: MusicArgs, signal?: AgentSignal) => generateAudio(ctx, musicCall(args), args.model, signal),
    generateSound: (ctx: AgentCtx, args: SoundArgs, signal?: AgentSignal) => generateAudio(ctx, soundCall(args), args.model, signal),
    transcribeAudio: (ctx: AgentCtx, args: TranscribeArgs, signal?: AgentSignal) => transcribe(ctx, args, signal),
    job, request, approve, decline, onSettled, reconcile, pendingContext, deliver, activeSubChats, sweep: () => { requestsFresh() },
  }
}

export type StudioAgent = ReturnType<typeof createStudioAgent>
