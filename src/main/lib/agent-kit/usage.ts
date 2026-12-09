/**
 * What an API-agent turn used, as message metadata: the keys the chat usage line and the limits estimate
 * (usage-limits/estimate.ts) already read for the other engines (inputTokens, outputTokens, totalTokens, totalCostUsd).
 * The cost is only what the endpoint itself reports (OpenRouter sends `usage.cost`); Gora does not price tokens.
 */
export interface UsageTotals { cost: number; hasCost: boolean }

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined)

/** Adds the cost one step reported (raw provider usage, or OpenRouter metadata) to `totals`. */
export function addStepCost(totals: UsageTotals, step: { usage?: { raw?: unknown }; providerMetadata?: Record<string, any> } | undefined): void {
  const raw = (step?.usage?.raw ?? {}) as { cost?: unknown; total_cost?: unknown }
  const viaMetadata = Object.values(step?.providerMetadata ?? {}).map((entry) => num((entry as any)?.usage?.cost ?? (entry as any)?.cost)).find((value) => value !== undefined)
  const cost = num(raw.cost) ?? num(raw.total_cost) ?? viaMetadata
  if (cost !== undefined) { totals.cost += cost; totals.hasCost = true }
}

/** The metadata of the finish: the turn's usage plus what the compaction summaries used. */
export function usageMetadata(usage: any, totals: UsageTotals, extra?: { inputTokens: number; outputTokens: number }): Record<string, number> {
  const input = (num(usage?.inputTokens) ?? 0) + (extra?.inputTokens ?? 0)
  const output = (num(usage?.outputTokens) ?? 0) + (extra?.outputTokens ?? 0)
  const total = (num(usage?.totalTokens) ?? (num(usage?.inputTokens) ?? 0) + (num(usage?.outputTokens) ?? 0)) + (extra ? extra.inputTokens + extra.outputTokens : 0)
  if (!total && !input && !output) return {}
  return {
    inputTokens: input, outputTokens: output, totalTokens: total || input + output,
    ...(num(usage?.reasoningTokens) ? { reasoningTokens: num(usage.reasoningTokens)! } : {}),
    ...(num(usage?.cachedInputTokens) ? { cachedInputTokens: num(usage.cachedInputTokens)! } : {}),
    ...(totals.hasCost ? { totalCostUsd: Math.round(totals.cost * 1e6) / 1e6 } : {}),
  }
}
