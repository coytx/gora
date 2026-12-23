/**
 * Codex and the agent Docker runtime. codex-acp starts in its default mode
 * (workspace-write sandbox, network off), which cannot reach the Docker socket
 * or the published ports. When the Docker feature is ON, a Codex session is put
 * in the adapter's full-access mode. Kept apart so it can be reverted alone.
 */
import { isAgentDockerEnabled } from "../../server-runtime/docker-guide"
import { isPrivateChat, isPrivatePath } from "../../project-visibility"

/** The id of codex-acp's "Full access" mode (@agentclientprotocol/codex-acp, AgentMode.AgentFullAccess). */
export const CODEX_FULL_ACCESS_MODE = "agent-full-access"

type ModeProvider = { setMode(modeId: string): Promise<void> }

/** The mode the session reports (library internals, as session-model.ts reads them). */
const currentMode = (provider: ModeProvider) =>
  (provider as unknown as { model?: { sessionResponse?: { modes?: { currentModeId?: string } } } }).model?.sessionResponse?.modes?.currentModeId

const applied = new WeakSet<object>()

/**
 * Private projects never get full-access mode (it reaches the Docker socket and the whole host): their agents
 * stay in codex-acp's workspace-write sandbox. `cwd` is the session's folder, `chatId` its chat when known.
 * Fails closed: a check that cannot run counts as private.
 */
export function isPrivateSession(cwd: string | undefined, chatId?: string | null): boolean {
  try {
    return (chatId ? isPrivateChat(chatId) : false) || (cwd ? isPrivatePath(cwd) : false)
  } catch {
    return true
  }
}

/** Whether a session of this engine must run in full-access mode: the feature is ON and the engine is Codex. */
export function codexNeedsFullAccess(engine: string, env: Record<string, string | undefined> = process.env, socketExists?: (path: string) => boolean): boolean {
  return engine === "codex" && isAgentDockerEnabled(env, socketExists)
}

/** Gora changed the session's mode (plan mode): full access is selected again on the next turn that works. */
export function forgetCodexDockerMode(provider: object): void {
  applied.delete(provider)
}

/** Selects full access on a Codex session when the Docker feature is ON; a failure is logged, never thrown. Once per provider. */
export async function applyCodexDockerMode(
  provider: ModeProvider,
  engine: string,
  log: { warn: (message: string, ...args: any[]) => void },
  gate: boolean = codexNeedsFullAccess(engine),
): Promise<boolean> {
  if (!gate || applied.has(provider)) return false
  if (currentMode(provider) === CODEX_FULL_ACCESS_MODE) {
    applied.add(provider)
    return false
  }
  try {
    await provider.setMode(CODEX_FULL_ACCESS_MODE)
    applied.add(provider)
    return true
  } catch (error) {
    log.warn("codex full-access mode for the Docker runtime was not set:", error)
    return false
  }
}
