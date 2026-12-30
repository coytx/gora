/** Generated transcripts only, repeatable by seed. */
export function random(seed: number): () => number {
  let state = seed >>> 0 || 1
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x1_0000_0000
  }
}

const WORDS = ["hello", "мир", "файл", "😀", 'a "quoted" word', "back\\slash", "line\nbreak", "\u2028sep", "\ud83d", "100%", "under_score", "<tag>"]

export function generator(seed: number) {
  const next = random(seed)
  const int = (below: number) => Math.floor(next() * below)
  const words = (count: number) => Array.from({ length: count }, () => WORDS[int(WORDS.length)]).join(" ")
  let serial = 0
  const tool = (): Record<string, unknown> => {
    const kind = int(5)
    const file = `/p/src/f${int(6)}.ts`
    const base = { toolCallId: `call-${serial}-${int(1e6)}`, state: "output-available" }
    if (kind === 0) return { ...base, type: "tool-Edit", toolName: "Edit", input: { file_path: file, old_string: words(int(20)), new_string: words(int(20)) }, output: { ok: true } }
    if (kind === 1) return { ...base, type: "tool-Write", toolName: "Write", input: { file_path: file, content: words(int(40)) }, output: words(3) }
    if (kind === 2) return { ...base, type: "tool-ExitPlanMode", toolName: "ExitPlanMode", input: { plan: words(10) }, ...(next() < 0.7 ? { output: { plan: words(2) } } : {}) }
    return { ...base, type: "tool-Bash", toolName: "Bash", input: { command: words(4) }, output: { stdout: words(next() < 0.05 ? 3000 : int(30)) } }
  }
  const message = (role?: "user" | "assistant", id?: string | null): Record<string, any> => {
    serial++
    const who = role ?? (next() < 0.4 ? "user" : "assistant")
    const parts: unknown[] = [{ type: "text", text: words(int(next() < 0.05 ? 2000 : 25)) }]
    if (who === "assistant") for (let n = int(4); n > 0; n--) parts.push(tool())
    const metadata: Record<string, unknown> = { createdAt: 1_700_000_000_000 + serial }
    if (who === "user" && next() < 0.3) Object.assign(metadata, { provider: ["claude", "kimi"][int(2)], model: `m${int(4)}` })
    if (who === "assistant" && next() < 0.5) metadata.usage = { inputTokens: int(1000), outputTokens: int(1000) }
    const made: Record<string, any> = { role: who, parts, metadata }
    return id === null ? made : { id: id ?? `m${seed}-${serial}`, ...made }
  }
  return { next, int, words, message, messages: (count: number) => Array.from({ length: count }, () => message()) }
}
