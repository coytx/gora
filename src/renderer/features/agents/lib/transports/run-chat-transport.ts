import { extractFiles, type FileAttachment } from "../file-parts"
import type { ChatTransport, UIMessage } from "ai"
import { readStoredImageBase64 } from "../stored-image"
import type { DocumentContext } from "../../../../../shared/document-context"
import type { ChatProviderId } from "../../../../../shared/provider-policy"
import { trpcClient } from "../../../../lib/trpc"
import { pinSubChatProvider } from "../sub-chat-provider-overrides"
import { stopIntent } from "./chat-stop"
import { handleLimitErrorChunk } from "../../../limits/limit-error"
import { publishFailedNotice, publishRouteNote } from "../run-replay"
import { isExplicitPickFor } from "../chat-choice-writer"
import {
  attachRun,
  reconnectToRun,
  stampRunMessageId,
  startRun,
  viewedChat,
  type ResumableChat,
  type RunAttachment,
  type RunViewerControls,
  type StartedRun,
} from "../run-replay"

export type UIMessageChunk = any
export type AgentMode = "plan" | "agent"

/** Image attachment matching the tRPC schema. */
export type ImageAttachment = {
  base64Data: string
  mediaType: string
  filename?: string
}

export interface RunChatTransportConfig {
  chatId: string
  subChatId: string
  /** Working directory of the turn (the worktree). */
  cwd: string
  /** Original project path for MCP config lookup when `cwd` is a worktree. */
  projectPath?: string
  /** Mode the transport was created with; `readMode` supplies the live one per turn. */
  mode: AgentMode
  /** The sub-chat's current mode (the user may toggle it after creation); undefined falls back to `mode`. */
  readMode?: () => AgentMode | undefined
  documentContext?: () => DocumentContext
  /** Document sessions live outside the workspace Chat store. */
  getChat?: () => ResumableChat
}

/** The viewer a transport is feeding into its Chat. */
interface OpenViewer {
  runId: string | null
  detach: () => void
  /** Stop for a viewer whose Chat holds no abort signal for it (a resumed stream). */
  stop?: () => void
}

/** What one turn hands the engine hooks. A replay carries an empty prompt. */
export interface TurnContext {
  messages: UIMessage[]
  lastUser: UIMessage | undefined
  prompt: string
  images: ImageAttachment[]
  /** Documents attached to the message (assets); the server copies them into the worktree. */
  files?: FileAttachment[]
  mode: AgentMode
  abortSignal?: AbortSignal
  /** Set by the engine when it drops the previous engine session for this turn. */
  forceNewSession: boolean
  /** True for a reconnect / replay of a persisted run (never a send). */
  replay: boolean
}

export type PreparedTurn =
  | { input: Record<string, unknown> }
  /** A precondition failed before the runtime: hand this stream to the Chat instead. */
  | { stream: ReadableStream<UIMessageChunk> }

/** Concatenate the user's text with hidden file-content parts (added to the prompt, not shown). */
export function extractText(message: UIMessage | undefined): string {
  if (!message?.parts) return ""
  const textParts: string[] = []
  const fileContents: string[] = []
  for (const part of message.parts) {
    const value = part as any
    if (value.type === "text" && value.text) {
      textParts.push(value.text)
    } else if (value.type === "file-content") {
      const fileName = value.filePath?.split("/").pop() || value.filePath || "file"
      fileContents.push(`\n--- ${fileName} ---\n${value.content}`)
    }
  }
  return textParts.join("\n") + fileContents.join("")
}

/** Images of a user message: `data-image` parts and persisted `file` parts with a data URL. */
export function extractImages(message: UIMessage | undefined): ImageAttachment[] {
  if (!message?.parts) return []
  const images: ImageAttachment[] = []
  for (const part of message.parts) {
    const value = part as any
    if (value.type === "data-image" && value.data?.base64Data && value.data?.mediaType) {
      images.push({
        base64Data: value.data.base64Data,
        mediaType: value.data.mediaType,
        filename: value.data.filename,
      })
    } else if (part.type === "file" && part.mediaType.startsWith("image/") && typeof part.url === "string") {
      const data = /^data:(image\/[^;,]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(part.url)
      if (data) images.push({ mediaType: data[1]!, base64Data: data[2]!, ...(part.filename ? { filename: part.filename } : {}) })
    }
  }
  return images
}

function isAssetOnlyImage(part: any): boolean {
  return part?.type === "data-image" && !part.data?.base64Data && typeof part.data?.assetId === "string" && typeof part.data?.mediaType === "string"
}

function hasAssetOnlyImages(message: UIMessage | undefined): boolean {
  return Boolean(message?.parts?.some(isAssetOnlyImage))
}

/**
 * `extractImages` plus the pictures the server moved to the asset store (a `data-image` part with an
 * `assetId` and no inline payload), fetched from `gora-asset://`. A picture that cannot be fetched is skipped.
 */
export async function extractImagesWithAssets(message: UIMessage | undefined): Promise<ImageAttachment[]> {
  const images = extractImages(message)
  if (!message?.parts) return images
  for (const part of message.parts) {
    const value = part as any
    if (!isAssetOnlyImage(value)) continue
    const base64Data = await readStoredImageBase64(value.data)
    if (base64Data) images.push({ base64Data, mediaType: value.data.mediaType, filename: value.data.filename })
  }
  return images
}

/**
 * One viewer of a durable run (server-runtime S11–S13), shared by every engine.
 *
 * The main process owns the turn: `runs.start` persists the user message and
 * the run before any provider call, this stream is one viewer of it
 * (`runs.attach`), Stop cancels explicitly, and a reader that merely goes away
 * only detaches. Engines plug in through small hooks: how to build the input,
 * what to do per chunk, how a rejected start surfaces, and cleanup.
 */
export abstract class RunChatTransport<C extends RunChatTransportConfig = RunChatTransportConfig>
  implements ChatTransport<UIMessage>
{
  constructor(protected readonly config: C) {}

  /**
   * The viewer stream this transport is feeding into its Chat (one transport
   * per Chat), until that stream ends. A second viewer of the same Chat would
   * make the AI SDK interleave two copies of the run's message.
   */
  private viewer: OpenViewer | null = null

  /** `runs.provider` discriminator this transport starts and resumes. */
  abstract readonly provider: string
  /** Short name for log lines. */
  protected abstract readonly tag: string

  /** Synchronous start-of-turn hook: runs before the first await of a send. */
  protected onTurnStart(_turn: TurnContext): void {}
  /** Build the engine input (availability, session, model). Throw to reject the send. */
  protected abstract prepareTurn(turn: TurnContext): Promise<PreparedTurn>
  /** Per-chunk side effects and normalisation. Return null to drop a chunk. */
  protected transformChunk(chunk: UIMessageChunk, _viewer: RunViewerControls, _turn: TurnContext): UIMessageChunk | null {
    return chunk
  }
  /** Called before the stream fails on a non-recoverable subscription error. */
  protected onAttachFailure(_error: unknown): void {}
  /** Whether the first send records this provider on the sub-chat. */
  protected get pinsProvider(): boolean {
    return true
  }
  /** How a rejected `runs.start` surfaces: an error chunk + finish, or a failed stream. */
  protected get startFailure(): "chunk" | "reject" {
    return "chunk"
  }
  /** Engine-specific teardown when the Chat is dropped. */
  cleanup(): void {}

  get subChatId(): string {
    return this.config.subChatId
  }

  /** The sub-chat's live mode (the user may toggle it after the transport was created). */
  protected currentMode(): AgentMode {
    return this.config.readMode?.() ?? this.config.mode
  }

  protected log(line: string): void {
    console.log(`[${this.tag}] sub=${this.config.subChatId.slice(-8)} ${line}`)
  }

  async sendMessages(options: {
    messages: UIMessage[]
    abortSignal?: AbortSignal
  }): Promise<ReadableStream<UIMessageChunk>> {
    const lastUser = [...options.messages].reverse().find((message) => message.role === "user")
    const turn: TurnContext = {
      messages: options.messages,
      lastUser,
      prompt: extractText(lastUser),
      // No await unless a picture lives in the asset store: the turn is prepared synchronously otherwise.
      images: hasAssetOnlyImages(lastUser) ? await extractImagesWithAssets(lastUser) : extractImages(lastUser),
      files: extractFiles(lastUser),
      mode: this.currentMode(),
      abortSignal: options.abortSignal,
      forceNewSession: false,
      replay: false,
    }
    this.onTurnStart(turn)
    // First send pins this sub-chat to the provider it actually used.
    if (this.pinsProvider) pinSubChatProvider(this.config.subChatId, this.provider as ChatProviderId)

    const prepared = await this.prepareTurn(turn)
    if ("stream" in prepared) return prepared.stream

    // A viewer still open here (a resumed stream nobody stopped) must stop
    // writing into the Chat before this turn streams; the new run supersedes
    // its run anyway.
    this.releaseViewer("a new turn starts")
    this.log(`start cwd=${this.config.cwd} projectPath=${this.config.projectPath || "(not set)"}`)
    return this.openRunStream({
      start: () =>
        startRun({
          client: trpcClient,
          subChatId: this.config.subChatId,
          messageId: lastUser?.id,
          provider: this.provider,
          input: turn.files?.length ? { ...prepared.input, files: turn.files } : prepared.input,
          ...(isExplicitPickFor(this.config.subChatId, this.provider) ? { providerSource: "user" as const } : {}),
          log: (line) => this.log(`run ${line}`),
        }),
      abortSignal: options.abortSignal,
      messageId: lastUser?.id,
      turn,
    })
  }

  /**
   * Resume viewing this sub-chat's run after a reload / restart / reconnect:
   * a still-running run streams on from its persisted events, a finished one
   * is already in the transcript, an interrupted one is replayed under a notice.
   */
  async reconnectToStream(): Promise<ReadableStream<UIMessageChunk> | null> {
    if (this.viewer) {
      // Still streaming this run into the Chat: a second viewer would double it.
      this.log(`resume skipped: already viewing run ${this.viewer.runId?.slice(-8) ?? "pending"}`)
      return null
    }
    return reconnectToRun({
      client: trpcClient,
      subChatId: this.config.subChatId,
      chat: this.config.getChat?.(),
      acceptsProvider: (provider) => provider === this.provider,
      log: (line) => this.log(`resume ${line}`),
      buildStream: (run, afterSeq) =>
        this.openRunStream({
          start: async () => ({
            started: { runId: run.id, status: run.status, lastSeq: run.lastSeq, deduplicated: true },
            clientMessageId: run.clientMessageId,
          }),
          afterSeq,
          turn: this.replayTurn(),
        }),
    })
  }

  /**
   * Stop for a stream the Chat cannot abort. The AI SDK aborts only the signal
   * it hands `sendMessages`; a stream from `reconnectToStream` gets none. This
   * is that stream's Stop, the same as on a sent turn: cancel the run on the
   * server (`runs.cancel`) and close the stream, so the Chat goes ready.
   * Returns false when no such viewer is open (a sent turn stops by its signal).
   */
  stopViewer(): boolean {
    const stop = this.viewer?.stop
    if (!stop) return false
    stop()
    return true
  }

  /** Stop the open viewer feeding the Chat (never cancels its run). */
  private releaseViewer(why: string): void {
    const current = this.viewer
    if (!current) return
    this.viewer = null
    this.log(`detach viewer of run ${current.runId?.slice(-8) ?? "pending"}: ${why}`)
    current.detach()
  }

  protected replayTurn(): TurnContext {
    return {
      messages: [],
      lastUser: undefined,
      prompt: "",
      images: [],
      mode: this.config.mode,
      forceNewSession: false,
      replay: true,
    }
  }

  /**
   * A viewer stream of one run: `start` accepts (or re-finds) the run, then
   * `attachRun` delivers its events after `afterSeq`, deduplicated by seq.
   * Stop (abort) cancels the run; a cancelled reader only stops viewing.
   */
  protected openRunStream(params: {
    start: () => Promise<StartedRun>
    abortSignal?: AbortSignal
    afterSeq?: number
    messageId?: string
    turn: TurnContext
  }): ReadableStream<UIMessageChunk> {
    const { subChatId } = this.config
    const transform = (chunk: UIMessageChunk, viewer: RunViewerControls) => {
      // A provider limit: the human message and the switch offer, for every engine alike.
      if (chunk.type === "error") {
        // The chat shows the failure as a card at the place of the answer, whatever the engine toasts.
        if (typeof chunk.errorText === "string" && chunk.errorText && !params.turn.replay) publishFailedNotice(subChatId, chunk.errorText)
        const limited = handleLimitErrorChunk(chunk, { providerId: this.provider, subChatId, replay: params.turn.replay })
        if (limited) return limited
      }
      return this.transformChunk(chunk, viewer, params.turn)
    }
    let detachViewer: (() => void) | undefined
    return new ReadableStream<UIMessageChunk>({
      start: (controller) => {
        let attachment: RunAttachment | null = null
        let runId: string | null = null
        let detached = false
        let aborted = false
        let finished = false
        // A resumed stream comes with no signal: its own one, aborted by stopViewer.
        const ownStop = params.abortSignal ? null : new AbortController()
        const abortSignal = params.abortSignal ?? ownStop!.signal
        const self: OpenViewer = { runId: null, detach: () => detach() }
        if (ownStop) self.stop = () => ownStop.abort()
        this.viewer = self
        const release = () => {
          if (this.viewer === self) this.viewer = null
        }
        // Why Stop was pressed (chat-stop.ts), kept for a run that is accepted only after it.
        let keepHelpers: boolean | undefined
        const cancelRun = (id: string) => {
          void trpcClient.runs.cancel
            .mutate({ runId: id, ...(keepHelpers === undefined ? {} : { keepHelpers }) })
            .catch((error: unknown) => this.log(`cancel failed: ${error instanceof Error ? error.message : String(error)}`))
        }
        const detach = () => {
          release()
          detached = true
          abortSignal.removeEventListener("abort", abort)
          attachment?.detach()
        }
        // Stop: the run is owned by the main process, so cancel explicitly;
        // detaching alone would leave it running. Stop UX stays immediate.
        const abort = (): void => {
          if (finished) return
          this.log(`abort run=${runId ? runId.slice(-8) : "pending"}`)
          aborted = true
          keepHelpers = stopIntent(subChatId)
          // Deltas still waiting to be merged arrived before Stop: they are shown.
          attachment?.flush()
          detach()
          if (runId) cancelRun(runId)
          try {
            controller.close()
          } catch {
            // Already closed
          }
        }
        detachViewer = detach
        abortSignal.addEventListener("abort", abort, { once: true })
        if (abortSignal.aborted) {
          abort()
          return
        }

        void (async () => {
          let started: StartedRun
          try {
            started = await params.start()
          } catch (error) {
            abortSignal.removeEventListener("abort", abort)
            if (aborted || detached) return
            finished = true
            release()
            this.failStart(controller, error, transform)
            return
          }
          runId = started.started.runId
          self.runId = runId
          const acceptedRunId = runId
          if (aborted) {
            // Stop arrived before acceptance returned: the run exists now, cancel it.
            cancelRun(runId)
            return
          }
          if (detached) return
          attachment = attachRun({
            client: trpcClient,
            subChatId,
            runId,
            afterSeq: params.afterSeq ?? 0,
            controller,
            messageId: params.messageId,
            transform: (chunk, viewer) => {
              if (chunk.type === "finish") {
                finished = true
                abortSignal.removeEventListener("abort", abort)
              }
              // Every viewer of this run writes into the run's one message.
              const stamped =
                chunk.type === "start"
                  ? stampRunMessageId(chunk, acceptedRunId, viewedChat(subChatId, this.config.getChat?.()))
                  : chunk
              return transform(stamped, viewer)
            },
            onSnapshot: (run) => this.log(`attach run=${run.id.slice(-8)} status=${run.status} seq=${run.lastSeq}`),
            onFailure: (error) => this.onAttachFailure(error),
            onSettled: release,
            log: (line) => this.log(`view ${line}`),
          })
          if (detached) attachment.detach()
        })()
      },
      cancel: () => detachViewer?.(),
    })
  }

  /** Nothing was accepted: surface it the way this engine always did. */
  private failStart(
    controller: ReadableStreamDefaultController<UIMessageChunk>,
    error: unknown,
    transform: (chunk: UIMessageChunk, viewer: RunViewerControls) => UIMessageChunk | null,
  ): void {
    const message = error instanceof Error ? error.message : String(error)
    this.log(`start failed: ${message}`)
    publishFailedNotice(this.config.subChatId, message)
    if (this.startFailure === "reject") {
      controller.error(error)
      return
    }
    // Error chunk (toast via transformChunk) + finish, so the Chat returns to ready.
    const viewer: RunViewerControls = {
      fail: (err) => controller.error(err),
      close: () => controller.close(),
    }
    const chunk = transform({ type: "error", errorText: message }, viewer)
    try {
      if (chunk) controller.enqueue(chunk)
      controller.enqueue({ type: "finish" })
      controller.close()
    } catch {
      // Already closed
    }
  }
}
