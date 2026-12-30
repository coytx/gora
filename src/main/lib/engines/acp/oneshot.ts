/**
 * One answer from an ACP engine (Kimi, Codex) for `oneShotLlm`
 * (life/hub-llm.ts): a throwaway session in an empty temp folder, no MCP
 * servers, every tool permission refused (Codex also in read-only mode), one
 * prompt, the text collected, and the agent process always killed. It reuses
 * the engine definitions and the provider of the chat engine — no protocol
 * code of its own. Errors are plain Russian reasons.
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { streamText } from "ai"
import { watchAcpAgentProcess } from "../../acp-process-watch"
import { buildCodexProviderEnv, getCodexAuthMethodId } from "../../codex-cli"
import { codexAdapterLaunch } from "../../codex-runtime"
import { demoBlocked, isDemoMode } from "../../demo"
import { getProviderRuntimeSecrets } from "../../provider-availability"
import {
  assertAcpEngineAvailable,
  engineHooks,
  getAcpEngineDefinition,
  resolveAcpLaunch,
  resolveAcpModel,
  type AcpLaunch,
  type RuntimeSecrets,
} from "./definitions"
import { createAcpProvider } from "./provider"

export type OneShotAcpEngine = "kimi" | "codex"

export type AcpOneShotInput = {
  engine: OneShotAcpEngine
  /** Concrete model id; null = the account's current model. */
  model: string | null
  system: string
  prompt: string
  timeoutMs: number
  /** The caller left: stop and kill the agent. */
  signal?: AbortSignal
  /** Replaces the closing «text only» line of the instructions. */
  note?: string
  /** The prompt is untrusted: the first tool call ends the run (a read needs no permission, so refusing is not enough). */
  stopOnToolCall?: boolean
}

export const ACP_ONE_SHOT_LABELS: Record<OneShotAcpEngine, string> = { kimi: "Kimi", codex: "Codex" }

// i18n-ignore: instruction sent to the model
const NO_TOOLS = "Отвечай только текстом. Не используй инструменты, файлы и команды."

/** The launch without MCP servers. Codex skips its `codex mcp list` launch (the discovery launch, like getCodexModelCatalog). */
async function oneShotLaunch(engine: OneShotAcpEngine, cwd: string, model: string, secrets: RuntimeSecrets): Promise<AcpLaunch> {
  if (engine === "codex") {
    const auth = secrets.codexApiKey ? { apiKey: secrets.codexApiKey } : undefined
    const launch = codexAdapterLaunch()
    return {
      command: launch.command,
      args: launch.args,
      env: { ...buildCodexProviderEnv(auth), ...launch.env },
      mcpServers: [],
      authMethodId: getCodexAuthMethodId(auth),
      fingerprint: "codex:oneshot",
    }
  }
  const launch = await resolveAcpLaunch({ engine, cwd, model, secrets, sessionName: `oneshot-${Date.now().toString(36)}` })
  return { ...launch, mcpServers: [] }
}

type PermissionRequest = { options?: Array<{ optionId: string; kind?: string }> }

/** The ACP client approves the first option by default; a one-shot answer refuses every tool. */
export function refusePermission(request: PermissionRequest) {
  const reject = request.options?.find((o) => o.kind === "reject_once") ?? request.options?.find((o) => o.kind === "reject_always")
  return reject ? { outcome: { outcome: "selected" as const, optionId: reject.optionId } } : { outcome: { outcome: "cancelled" as const } }
}

function untilAborted<T>(promise: Promise<T>, signal: AbortSignal, reason: () => string): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(reason()))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error(reason()))
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value) },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error) },
    )
  })
}

export async function acpOneShot(input: AcpOneShotInput): Promise<string> {
  if (isDemoMode()) demoBlocked("ACP one-shot")
  const { engine } = input
  const label = ACP_ONE_SHOT_LABELS[engine]
  try {
    await assertAcpEngineAvailable(engine)
  } catch {
    throw new Error("не подключён") // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
  }
  const secrets = await getProviderRuntimeSecrets()
  const definition = getAcpEngineDefinition(engine)
  const { resolvedModel, engineModelId } = resolveAcpModel(engine, input.model ?? undefined, secrets)
  const dir = await mkdtemp(join(tmpdir(), "gora-oneshot-"))
  const controller = new AbortController()
  let failure: string | null = null
  const fail = (why: string) => {
    failure ??= why
    controller.abort()
  }
  const timer = setTimeout(() => fail("модель не ответила вовремя"), input.timeoutMs) // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
  timer.unref?.()
  const leave = () => fail("запрос прерван") // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
  if (input.signal?.aborted) leave()
  input.signal?.addEventListener("abort", leave, { once: true })
  let provider: ReturnType<typeof createAcpProvider> | null = null
  let stopWatch: () => void = () => {}
  const why = () => failure ?? "запрос прерван" // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
  try {
    if (failure) throw new Error(failure)
    const launch = await oneShotLaunch(engine, dir, resolvedModel, secrets)
    if (failure) throw new Error(failure)
    provider = createAcpProvider(launch, dir, { persistSession: false, engine })
    // The model id first: initSession would otherwise create the model without one.
    const model = provider.languageModel(engineModelId)
    stopWatch = watchAcpAgentProcess(provider, ({ code, signal }) => fail(`процесс ${label} завершился (${signal ?? `код ${code ?? "?"}`})`)) // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
    const session = await untilAborted(provider.initSession(), controller.signal, why)
    // Library internals (as acp-process-watch reads `model.agentProcess`): the client exists once connected.
    ;(provider as unknown as { model?: { client?: { setPermissionRequestHandler?: (h: (r: PermissionRequest) => unknown) => void } } })
      .model?.client?.setPermissionRequestHandler?.(refusePermission)
    if (engine === "codex" && session?.modes?.availableModes?.some((m: { id: string }) => m.id === "read-only")) {
      await untilAborted(provider.setMode("read-only"), controller.signal, why)
    }
    const result = streamText({
      model,
      system: `${input.system}\n\n${input.note ?? NO_TOOLS}`,
      messages: [{ role: "user", content: input.prompt }],
      tools: provider.tools ?? {},
      abortSignal: controller.signal,
    })
    const collect = async () => {
      let text = ""
      for await (const part of result.fullStream) {
        if (part.type === "text-delta") text += part.text
        else if (input.stopOnToolCall && (part.type === "tool-call" || part.type === "tool-input-start")) {
          throw new Error("модель попыталась использовать инструмент") // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
        }
        else if (part.type === "error") throw new Error(engineHooks.describeError(definition, part.error))
      }
      return text
    }
    const text = (await untilAborted(collect(), controller.signal, why)).trim()
    if (!text) throw new Error("пустой ответ") // i18n-ignore: failure reason for logs and the fallback chain (tests and hub-llm read it)
    return text
  } catch (error) {
    if (failure) throw new Error(failure)
    throw new Error(error instanceof Error ? error.message : engineHooks.describeError(definition, error))
  } finally {
    clearTimeout(timer)
    input.signal?.removeEventListener("abort", leave)
    stopWatch()
    try { provider?.cleanup() } catch { /* already gone */ }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}
