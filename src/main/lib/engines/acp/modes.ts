/**
 * Gora's plan / agent mode on an ACP session. An agent has modes of its own
 * (OpenCode `build` / `plan`, Antigravity `default` / `accept-edits` / `plan`)
 * offered either as session modes (`session/set_mode`) or as a `mode` config
 * option; plan mode of a chat, task or child selects the agent's read-only
 * mode, and agent mode puts it back to the one that works. The mapping is
 * data: the spec's exact ids or patterns (shared/acp-agent-spec `mapGoraMode`).
 * An agent without such a mode is held to plan mode by the permission policy
 * (permissions.ts) instead.
 *
 * The session answer of a resumed session carries no modes (the library drops
 * `session/load`'s answer), so the recorded capabilities stand in for it.
 */
import type { ACPProvider } from "@mcpc-tech/acp-ai-provider"
import { mapGoraMode, sessionModeChoices, type AcpAgentSpec, type AcpModeChoice } from "../../../../shared/acp-agent-spec"
import { readAcpCaps } from "../../acp-agents/capabilities"
import { forgetCodexDockerMode } from "./codex-docker-mode"
import { permissionPolicyFor, type AcpPermissionPolicy } from "./permissions"

type ModeInternals = {
  connection?: {
    setSessionMode?: (params: { sessionId: string; modeId: string }) => Promise<unknown>
    setSessionConfigOption?: (params: { sessionId: string; configId: string; value: string }) => Promise<unknown>
  } | null
  sessionResponse?: unknown
  sessionId?: string | null
}

const internals = (provider: ACPProvider): ModeInternals | null => ((provider as unknown as { model?: ModeInternals }).model) ?? null

/** Per provider: the session, the mode last set on it and the one it was in before Gora first changed it. */
const applied = new WeakMap<ACPProvider, { sessionId: string; modeId: string; initial: string | null }>()

/**
 * Engines with sandbox / approval modes of their own, named exactly (codex-acp 2.2.2 `read-only`, Kimi 2.5.2 `plan`,
 * Cursor). Gora switches them for plan mode and back, and otherwise leaves them as the agent set them.
 * `remembered`: the agent keeps the mode with its session, so a resumed one may still be in plan mode.
 */
const OWN_MODES: Record<string, { plan: string; agent: string; remembered: boolean }> = {
  codex: { plan: "read-only", agent: "agent", remembered: false },
  kimi: { plan: "plan", agent: "default", remembered: true },
  cursor: { plan: "plan", agent: "agent", remembered: true },
}

export const hasOwnModes = (engine: string): boolean => Object.hasOwn(OWN_MODES, engine)

// i18n-ignore: instructions for the model
export const PLAN_MODE_PROMPT = "Gora plan mode is on for this message: investigate and answer with a plan. Do not create, edit or delete files and do not run commands that change anything, even if the message asks you to. The owner switches plan mode off when the plan is to be carried out."

/** The permission policy of a turn. An agent with modes of its own gets no commands in plan mode: what it asks for there is a way out of its sandbox. */
export function turnPolicy(engine: string, spec: AcpAgentSpec | null, mode: "plan" | "agent" | undefined, readOnly: boolean): AcpPermissionPolicy {
  const policy = permissionPolicyFor(spec, mode, hasOwnModes(engine) ? false : readOnly)
  // Codex asks to widen its sandbox as an `other` call.
  return engine === "codex" && mode === "plan" ? { ...policy, denyKinds: [...(policy.denyKinds ?? []), "other"] } : policy
}

export interface AppliedMode {
  /** The agent's mode id that is on now (null: the agent has no mode that maps). */
  modeId: string | null
  /** The agent's own read-only mode is on. */
  readOnly: boolean
}

export interface ApplyModeOptions {
  engine: string
  mode: "plan" | "agent" | undefined
  spec: AcpAgentSpec | null
  log?: { debug(...args: unknown[]): void; warn(...args: unknown[]): void }
}

/** The mode choices of this session: its own answer, else what the capability record remembers. */
function choicesFor(provider: ACPProvider, engine: string): { choices: AcpModeChoice[]; via: "mode" | "config-option" | null; optionId: string | null; current: string | null } {
  const fresh = sessionModeChoices(internals(provider)?.sessionResponse)
  if (fresh.choices.length) return fresh
  const caps = readAcpCaps(engine)
  if (!caps || !caps.modes.length) return { choices: [], via: null, optionId: null, current: null }
  return { choices: caps.modes.map((id) => ({ id, name: id, description: "" })), via: caps.modeVia, optionId: caps.modeOptionId, current: null }
}

/**
 * Puts the session in the agent's mode for Gora's `mode`. Never throws: a
 * refused switch is logged and reported as «no mode» so the caller falls back
 * to the permission policy. Only a change is sent.
 */
export async function applyAcpMode(provider: ACPProvider, options: ApplyModeOptions): Promise<AppliedMode> {
  const wanted = options.mode === "plan" ? "plan" : "agent"
  const internal = internals(provider)
  const sessionId = internal?.sessionId ?? provider.getSessionId()
  const known = OWN_MODES[options.engine]
  let found = choicesFor(provider, options.engine)
  // A resumed session with nothing recorded yet: the ids are known.
  if (known && !found.choices.length) found = { choices: [known.plan, known.agent].map((id) => ({ id, name: id, description: "" })), via: "mode", optionId: null, current: null }
  const previous = applied.get(provider)
  const own = previous?.sessionId === sessionId ? previous : null
  // Working on: an agent with its own modes is only touched to undo plan mode.
  if (known && wanted === "agent" && !own && !known.remembered) return { modeId: null, readOnly: false }
  let choice = mapGoraMode(wanted, found.choices, known ? { plan: known.plan, agent: known.agent } : options.spec?.modes)
  // Codex goes back to the mode it was in (the Docker runtime's full access is set again by its own step).
  if (known && !known.remembered && wanted === "agent" && own?.initial && own.initial !== known.plan) choice = found.choices.find((c) => c.id === own.initial) ?? choice
  // Back to work after a plan turn on an agent whose «works» mode is not named: the mode it was in before.
  if (!choice && wanted === "agent" && own?.initial) choice = found.choices.find((c) => c.id === own.initial) ?? null
  if (!internal || !sessionId || !choice || !found.via) return { modeId: null, readOnly: false }
  const current = own ? own.modeId : found.current
  // An own-mode agent can leave plan mode by itself (Kimi's plan approval): plan is sent again every turn.
  if (current === choice.id && !(known && wanted === "plan")) return { modeId: choice.id, readOnly: wanted === "plan" }
  try {
    if (found.via === "mode") {
      const set = internal.connection?.setSessionMode
      if (typeof set !== "function") return { modeId: null, readOnly: false }
      await set.call(internal.connection, { sessionId, modeId: choice.id })
    } else {
      const set = internal.connection?.setSessionConfigOption
      if (typeof set !== "function") return { modeId: null, readOnly: false }
      await set.call(internal.connection, { sessionId, configId: found.optionId ?? "mode", value: choice.id })
    }
    applied.set(provider, { sessionId, modeId: choice.id, initial: own ? own.initial : current ?? null })
    if (options.engine === "codex") forgetCodexDockerMode(provider)
    options.log?.debug(`${options.engine} mode ${current ?? "?"} → ${choice.id} (${wanted})`)
    return { modeId: choice.id, readOnly: wanted === "plan" }
  } catch (error) {
    options.log?.warn(`${options.engine} refused the mode ${choice.id}:`, error instanceof Error ? error.message : error)
    return { modeId: null, readOnly: false }
  }
}
