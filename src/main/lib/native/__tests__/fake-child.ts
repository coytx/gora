import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import type { NativeChild } from "../client"
import { createFrameReader, encodeFrame, PROTOCOL_VERSION } from "../frames"

export interface Sent {
  head: Record<string, unknown>
  body: Buffer
}

/** A child process that does what the test says. */
export class FakeChild extends EventEmitter implements NativeChild {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  sent: Sent[] = []
  killed: string | null = null
  /** Set to answer calls as they arrive. */
  onCall?: (head: Record<string, unknown>, body: Buffer) => void

  constructor(hello: number | null = PROTOCOL_VERSION) {
    super()
    const receive = createFrameReader((head, body) => {
      this.sent.push({ head, body: Buffer.from(body) })
      if (head.t === "call") this.onCall?.(head, body)
    })
    this.stdin.on("data", receive)
    this.stdin.on("end", () => queueMicrotask(() => this.exit(0)))
    if (hello !== null) this.say({ t: "hello", version: hello, build: "test" })
  }

  say(head: object, body?: Uint8Array): void {
    this.stdout.write(Buffer.concat(encodeFrame(head, body)))
  }

  exit(code: number): void {
    this.emit("exit", code, null)
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.killed = signal
    queueMicrotask(() => this.emit("exit", null, signal))
    return true
  }
}
