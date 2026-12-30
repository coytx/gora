/** What one run consumed, as its `message-metadata` events report it. */
export interface RunUsage {
  tokens: number
  cost: number | null
}

export function tokensOf(payload: string): RunUsage | null {
  try {
    const meta = (JSON.parse(payload) as { messageMetadata?: Record<string, unknown> }).messageMetadata
    if (!meta) return null
    const n = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0)
    const tokens = n(meta.totalTokens) || n(meta.inputTokens) + n(meta.outputTokens)
    if (!tokens) return null
    const cost = typeof meta.totalCostUsd === "number" && Number.isFinite(meta.totalCostUsd) ? meta.totalCostUsd : null
    return { tokens, cost }
  } catch {
    return null
  }
}
