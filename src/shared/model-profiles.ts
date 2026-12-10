/**
 * Capability profiles of the engines a subagent or project task can run on:
 * what a model is good and weak at (per task kind), how fast, how expensive,
 * how much context, whether it can use tools or see images, and its tier
 * (the owner's «не выше Sonnet» ceiling is a tier).
 *
 * Pure and generic: a built-in table by provider and model-id glob, runtime
 * facts that win over it (a failed tool-call test, a local model), and the
 * owner's own overrides (kv `model_profiles`). Nothing here knows a project.
 * The routing policy (`subagent-routing.ts`) and the selection gate
 * (`subagents/routing-policy.ts`) read profiles; the catalog attaches them.
 */
import { z } from "zod"

/** The built-in kinds of work. The set is open: any string is a kind, these are the ones profiles speak about. */
export const BUILTIN_TASK_KINDS = ["explore", "implement", "refactor", "review", "test", "debug", "research", "docs", "design", "bulk"] as const
export type TaskKind = (typeof BUILTIN_TASK_KINDS)[number] | (string & {})

export const MODEL_TIERS = ["light", "standard", "top"] as const
export type ModelTier = (typeof MODEL_TIERS)[number]
export const TIER_RANK: Record<ModelTier, number> = { light: 1, standard: 2, top: 3 }

export const COST_TIERS = ["free", "low", "mid", "high"] as const
export type CostTier = (typeof COST_TIERS)[number]

/** What a task or child needs from the engine; a candidate that cannot do it is not offered. */
export const ROUTING_REQUIREMENTS = ["tools", "vision", "long-context", "readonly"] as const
export type RoutingRequirement = (typeof ROUTING_REQUIREMENTS)[number]

export interface ModelProfile {
  strengths: TaskKind[]
  weakAt: TaskKind[]
  /** 1 slow … 5 fast. */
  speed: 1 | 2 | 3 | 4 | 5
  cost: CostTier
  /** Paid by a plan already (subscription), not per token. */
  subscription: boolean
  tier: ModelTier
  /** Context window in tokens, when known. */
  contextTokens?: number
  /** Can run shell and file tools. A model whose tool-call test failed cannot. */
  tools: boolean
  vision: boolean
  /** Safe for read-only work (it respects plan mode). */
  readonlyOk: boolean
  /** One English line for the agent that picks. */
  note?: string
  /**
   * Slow or unreliable by track record: never picked by ranking and refused when an AI names it, unless the
   * owner explicitly asked for it (`ownerRequested`). An owner's own choice is never blocked by it.
   */
  explicitOnly?: boolean
}

/** The owner's override of one profile field set: matched by provider and model glob. */
export const profileOverrideSchema = z.object({
  provider: z.string().min(1).max(200),
  model: z.string().min(1).max(500).optional(),
  strengths: z.array(z.string().min(1).max(40)).max(20).optional(),
  weakAt: z.array(z.string().min(1).max(40)).max(20).optional(),
  speed: z.number().int().min(1).max(5).optional(),
  cost: z.enum(COST_TIERS).optional(),
  tier: z.enum(MODEL_TIERS).optional(),
  contextTokens: z.number().int().positive().optional(),
  tools: z.boolean().optional(),
  vision: z.boolean().optional(),
  explicitOnly: z.boolean().optional(),
})
export type ProfileOverride = z.infer<typeof profileOverrideSchema>

export const profileOverridesSchema = z.object({
  revision: z.number().int().nonnegative(),
  overrides: z.array(profileOverrideSchema).max(200),
})
export type ProfileOverrides = z.infer<typeof profileOverridesSchema>

/** `*` matches any run of characters (anywhere in the pattern); anything else is an exact, case-insensitive match. */
export function globMatches(pattern: string | undefined, value: string): boolean {
  if (pattern === undefined || pattern === "*") return true
  const p = pattern.toLowerCase()
  const v = value.toLowerCase()
  if (!p.includes("*")) return v === p
  const parts = p.split("*")
  if (!v.startsWith(parts[0]!)) return false
  let at = parts[0]!.length
  for (let i = 1; i < parts.length - 1; i++) {
    const found = v.indexOf(parts[i]!, at)
    if (found < 0) return false
    at = found + parts[i]!.length
  }
  const last = parts[parts.length - 1]!
  return v.length - at >= last.length && v.endsWith(last)
}

interface BuiltinRule { provider: string; model?: string; profile: Partial<ModelProfile> }

const base = (patch: Partial<ModelProfile>): ModelProfile => ({
  strengths: [], weakAt: [], speed: 3, cost: "mid", subscription: false, tier: "standard",
  tools: true, vision: false, readonlyOk: true, ...patch,
})

/** First matching rule wins; a more specific model glob goes before the provider's catch-all. */
const BUILTIN_RULES: BuiltinRule[] = [
  // Engines with a poor track record (2026-12 latency analysis): explicit only, never routed to on their own.
  { provider: "opencode", model: "*big-pickle*", profile: { strengths: ["implement"], weakAt: ["refactor", "debug", "design"], speed: 1, cost: "low", tier: "light", explicitOnly: true, note: "Slow and unreliable (most runs fail or take hours): use only when the owner explicitly asks for it." } },
  { provider: "acp:*", model: "*deepseek*flash*", profile: { strengths: ["bulk"], weakAt: ["design", "debug", "refactor", "review"], speed: 1, cost: "low", tier: "light", explicitOnly: true, note: "Very slow in practice (hours per task): use only when the owner explicitly asks for it." } },
  { provider: "claude-code", model: "*opus*", profile: { strengths: ["design", "debug", "refactor", "review", "implement"], weakAt: ["bulk"], speed: 2, cost: "high", subscription: true, tier: "top", contextTokens: 200_000, vision: true, note: "Strongest reasoning: architecture, hard bugs, risky refactors. Slowest, the most expensive on the plan." } },
  { provider: "claude-code", model: "*haiku*", profile: { strengths: ["explore", "bulk", "docs", "test"], weakAt: ["design", "debug", "refactor"], speed: 5, cost: "low", subscription: true, tier: "light", contextTokens: 200_000, vision: true, note: "Fast and cheap: mechanical edits, quick lookups." } },
  { provider: "claude-code", model: "*sonnet*", profile: { strengths: ["implement", "refactor", "test", "debug", "docs", "review"], weakAt: [], speed: 4, cost: "mid", subscription: true, tier: "standard", contextTokens: 200_000, vision: true, note: "Strong everyday coding, faster than Opus." } },
  { provider: "claude-code", profile: { strengths: ["implement", "debug", "review"], speed: 3, cost: "mid", subscription: true, tier: "standard", contextTokens: 200_000, vision: true, note: "Claude Code with its default model." } },
  { provider: "codex", profile: { strengths: ["implement", "refactor", "test", "review", "debug"], weakAt: ["design"], speed: 3, cost: "mid", subscription: true, tier: "top", contextTokens: 400_000, vision: true, note: "Large implementations, refactors, test-driven fixes; an independent reviewer of Claude's work." } },
  { provider: "kimi", profile: { strengths: ["review", "research", "explore", "docs", "bulk"], weakAt: [], speed: 4, cost: "low", subscription: true, tier: "standard", contextTokens: 256_000, note: "Long context, fast and cheap: independent review, research across many files, second opinions." } },
  { provider: "cursor", profile: { strengths: ["implement", "refactor"], speed: 3, cost: "mid", subscription: true, tier: "standard", vision: true, note: "Cursor agent with the account's models." } },
  { provider: "opencode", profile: { strengths: ["implement", "explore", "bulk"], speed: 3, cost: "low", tier: "standard", note: "OpenCode through OpenRouter, pay per token." } },
  { provider: "qwen", profile: { strengths: ["implement", "explore", "bulk"], speed: 3, cost: "low", tier: "standard", note: "Qwen Code through OpenRouter, pay per token." } },
  { provider: "grok", profile: { strengths: ["research", "explore", "implement"], speed: 4, cost: "mid", tier: "standard", note: "Grok CLI." } },
  { provider: "antigravity", profile: { strengths: ["implement", "design", "research"], speed: 3, cost: "mid", tier: "standard", vision: true, note: "Google Antigravity." } },
  { provider: "acp:local-*", profile: { strengths: ["bulk", "docs", "explore"], weakAt: ["design", "debug", "refactor", "review", "research"], speed: 2, cost: "free", tier: "light", readonlyOk: true, note: "Local model on the owner's server: free and private, slower and weaker; serves one request at a time." } },
  { provider: "acp:*", profile: { strengths: [], speed: 3, cost: "mid", tier: "standard", note: "A custom ACP agent; strengths depend on the model behind it." } },
  { provider: "openai:*", profile: { strengths: ["bulk", "docs"], weakAt: [], speed: 3, cost: "low", tier: "standard", note: "An OpenAI-compatible API agent; quality is that of the model behind it." } },
]

export interface ProfileFacts {
  /** The catalog's tool-call test of this model. */
  toolCalls?: "works" | "fails" | "unknown"
  /** Provider kind of the catalog entry, to recognise local models whatever their id. */
  kind?: "subscription" | "api" | "local" | "custom-acp" | "api-agent"
}

/** The built-in profile of a provider/model before runtime facts and owner overrides. */
export function builtinProfile(provider: string, model: string | null | undefined): ModelProfile {
  const id = model ?? ""
  const rule = BUILTIN_RULES.find((item) => globMatches(item.provider, provider) && (item.model === undefined || (id !== "" && globMatches(item.model, id))))
  return base(rule?.profile ?? {})
}

/**
 * The profile of one engine: built-in table, then runtime facts (a failed tool-call test means no tools; a local
 * model is free, light and cannot take hard reasoning), then the owner's overrides in order.
 */
export function resolveProfile(provider: string, model: string | null | undefined, facts: ProfileFacts = {}, overrides: ProfileOverrides | null = null): ModelProfile {
  let profile = builtinProfile(provider, model)
  if (facts.kind === "local" && !provider.startsWith("acp:local-")) {
    profile = { ...profile, cost: "free", tier: "light", subscription: false }
  }
  if (facts.toolCalls === "fails") profile = { ...profile, tools: false, readonlyOk: false }
  for (const override of overrides?.overrides ?? []) {
    if (!globMatches(override.provider, provider)) continue
    if (override.model !== undefined && !globMatches(override.model, model ?? "")) continue
    profile = {
      ...profile,
      ...(override.strengths ? { strengths: override.strengths } : {}),
      ...(override.weakAt ? { weakAt: override.weakAt } : {}),
      ...(override.speed ? { speed: override.speed as ModelProfile["speed"] } : {}),
      ...(override.cost ? { cost: override.cost } : {}),
      ...(override.tier ? { tier: override.tier } : {}),
      ...(override.contextTokens ? { contextTokens: override.contextTokens } : {}),
      ...(override.tools !== undefined ? { tools: override.tools } : {}),
      ...(override.vision !== undefined ? { vision: override.vision } : {}),
      ...(override.explicitOnly !== undefined ? { explicitOnly: override.explicitOnly } : {}),
    }
  }
  // A failed tool-call test is a fact the owner cannot override into working.
  if (facts.toolCalls === "fails") profile = { ...profile, tools: false }
  return profile
}

/** The smaller view the catalog carries for the agent. */
export type CatalogProfile = Pick<ModelProfile, "strengths" | "weakAt" | "speed" | "cost" | "tier" | "tools" | "vision" | "contextTokens" | "note" | "explicitOnly">

export function catalogProfile(profile: ModelProfile): CatalogProfile {
  const { strengths, weakAt, speed, cost, tier, tools, vision, contextTokens, note, explicitOnly } = profile
  return { strengths, weakAt, speed, cost, tier, tools, vision, ...(contextTokens ? { contextTokens } : {}), ...(note ? { note } : {}), ...(explicitOnly ? { explicitOnly } : {}) }
}

/** Whether the profile can do what `requires` asks. Returns the first unmet requirement, or null. */
export function unmetRequirement(profile: ModelProfile, requires: readonly RoutingRequirement[] | undefined): RoutingRequirement | null {
  for (const item of requires ?? []) {
    if (item === "tools" && !profile.tools) return item
    if (item === "vision" && !profile.vision) return item
    if (item === "readonly" && !profile.readonlyOk) return item
    if (item === "long-context" && (profile.contextTokens ?? 0) < 200_000) return item
  }
  return null
}
