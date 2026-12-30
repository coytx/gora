import { z } from "zod"
import type { PrivateDisclosureAdmission } from "../runs/private-tool-results"

export type PrivateProviderId = "claude-code" | "codex"
export const privateTaskInputSchema = z
  .object({
    idempotencyKey: z.string().trim().min(1).max(200),
    subChatId: z.string().min(1).max(256),
    chatId: z.string().min(1).max(256),
    parentRunId: z.string().min(1).max(256).optional(),
    providerId: z.enum(["claude-code", "codex"]),
    modelId: z.string().trim().min(1).max(500),
    instruction: z.string().trim().min(1).max(12000),
    durationMs: z
      .number()
      .int()
      .min(1000)
      .max(30 * 60 * 1000)
      .default(10 * 60 * 1000),
  })
  .strict()
export type PrivateTaskInput = z.infer<typeof privateTaskInputSchema>
export interface PrivateTaskSnapshot {
  runId: string
  parentRunId: string | null
  subChatId: string
  chatId: string
  providerId: PrivateProviderId
  modelId: string
  instruction: string
  requestId: string | null
  expiresAt: number
  state:
    | "starting"
    | "waiting-owner"
    | "running"
    | "completed"
    | "cancelled"
    | "failed"
  notice: string
}
export const privateTaskSnapshotSchema: z.ZodType<PrivateTaskSnapshot> = z
  .object({
    runId: z.string(),
    parentRunId: z.string().nullable(),
    subChatId: z.string(),
    chatId: z.string(),
    providerId: z.enum(["claude-code", "codex"]),
    modelId: z.string(),
    instruction: z.string(),
    requestId: z.string().nullable(),
    expiresAt: z.number(),
    state: z.enum([
      "starting",
      "waiting-owner",
      "running",
      "completed",
      "cancelled",
      "failed",
    ]),
    notice: z.string(),
  })
  .strict()
export interface PrivateExecutionOwnerApi {
  list(): Promise<PrivateTaskSnapshot[]>
  start(
    input: PrivateTaskInput,
  ): Promise<{ runId: string; deduplicated: boolean }>
  cancel(runId: string): Promise<unknown>
  forget?(runId: string): Promise<unknown>
  output(runId: string): Promise<string | null>
  catalog?(): Promise<
    Array<{
      providerId: PrivateProviderId
      models: Array<{
        id: string
        name: string
        attested: boolean
        canAttest?: boolean
      }>
    }>
  >
  /** A notification contains metadata only. Polling remains a reconnect fallback. */
  subscribe?(listener: () => void): () => void
}
export interface PrivateInvocation {
  modelId: string
  prompt: string
  signal: AbortSignal
  /** Revalidate the original task and owner grant after async native setup,
   * immediately before the first provider-bound byte. */
  beforeDelivery?(): Promise<void>
  /** Canary checks the generated isolated profile before it is removed. */
  inspectBeforeCleanup?(roots: string[]): Promise<void>
  /** The turn's token counts, and the provider's own failure text. Private tasks pass neither. */
  onUsage?(usage: { promptTokens: number; completionTokens: number }): void
  onNativeError?(message: string): void
}
export interface PrivateProviderAdapter {
  providerId: PrivateProviderId
  mode: PrivateDisclosureAdmission["mode"]
  /** Actual native log roots; trusted composition must include the real profile. */
  nativeLogRoots: readonly string[]
  /** Trusted factory's exact executable, never a model/device supplied path.
   * Only immutable standard Codex arg0 aliases may use this exception. */
  readonly executablePath?: string
  /** Includes executable hash, fixed privacy options, and credential/profile scope. */
  fingerprint(): Promise<string>
  execute(input: PrivateInvocation): Promise<string>
}
export const PRIVATE_TASK_NOTICE =
  "The owner selects exact file versions for this task, provider and deadline. Plaintext leaves the Mac. Local private inputs and intermediate messages are excluded from Gora history. Revocation cannot erase copies already received by the provider."
