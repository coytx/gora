/**
 * One log line per voice turn with the stage times the server sees, to tell
 * where a slow spoken answer spends its time: recording → text, turn → first
 * word of the answer, turn → first sound. No message text. The three stages
 * are separate requests with no shared id; one person talks at a time, so the
 * last transcription belongs to the turn that follows it.
 */
const HEARD_FRESH_MS = 15_000
const GIVE_UP_MS = 2 * 60_000

type Turn = { label: string; at: number; asrMs: number | null; tokenMs: number | null; log: (line: string) => void; timer: ReturnType<typeof setTimeout> }

let heard: { ms: number; at: number } | null = null
let turn: Turn | null = null

const ms = (value: number | null) => (value === null ? "—" : `${value}ms`)

function finish(done: Turn, audio: string): void {
  if (turn !== done) return
  turn = null
  clearTimeout(done.timer)
  done.log(`[voice] turn ${done.label} asr=${ms(done.asrMs)} token=${ms(done.tokenMs)} audio=${audio}`)
}

/** A transcription ended (`asrMs`: how long the recognition took). */
export function noteVoiceHeard(asrMs: number): void {
  heard = { ms: asrMs, at: Date.now() }
}

/** A voice turn was accepted. `token` marks the answer's first words; `end` closes a turn that ended without any. */
export function startVoiceTurn(label: string, log: (line: string) => void = console.log): { token(): void; end(): void } {
  if (turn) finish(turn, "—")
  const now = Date.now()
  const current: Turn = {
    label, at: now, asrMs: heard && now - heard.at <= HEARD_FRESH_MS ? heard.ms : null, tokenMs: null, log,
    timer: setTimeout(() => finish(current, "—"), GIVE_UP_MS),
  }
  current.timer.unref?.()
  heard = null
  turn = current
  return {
    token: () => { current.tokenMs ??= Date.now() - current.at },
    end: () => { if (current.tokenMs === null) finish(current, "—") },
  }
}

/** First audio of a synthesis; counted for a turn only once its answer has words. */
export function noteVoiceAudio(engine: string, synthMs: number): void {
  if (!turn || turn.tokenMs === null) return
  finish(turn, `${Date.now() - turn.at}ms tts=${engine}/${synthMs}ms`)
}
