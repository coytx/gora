/**
 * A local model has few slots (llama.cpp `-np 1`: one request at a time). Two chats or a main agent and its helpers
 * asking the same server at once would not fail, but the second request would sit in the server's own queue with
 * nothing to show for it and, behind a proxy, time out. Here the requests to one server queue inside Gora, in order
 * of arrival: the chat shows «ждёт очереди» while it waits and the request goes out when a slot frees.
 *
 * The slot is held from the request until its response body is read to the end (or cancelled), never longer: a turn
 * waiting on one of its own tools holds no slot, so the queue cannot deadlock on a parent waiting for its helper.
 */
export interface SlotTicket { release(): void; /** The turn had to wait. */ waited: boolean }

interface Waiter { resolve(ticket: SlotTicket): void; reject(error: unknown): void; signal?: AbortSignal; onAbort?: () => void; notify?: (ahead: number) => void }

class Gate {
  private active = 0
  private readonly queue: Waiter[] = []
  constructor(readonly slots: number) {}

  get waiting(): number { return this.queue.length }
  get busy(): number { return this.active }

  acquire(options: { signal?: AbortSignal; onWait?: (ahead: number) => void } = {}): Promise<SlotTicket> {
    const { signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
    if (this.active < this.slots && this.queue.length === 0) return Promise.resolve(this.take(false))
    return new Promise<SlotTicket>((resolve, reject) => {
      const waiter: Waiter = { resolve, reject, signal, notify: options.onWait }
      waiter.onAbort = () => {
        const at = this.queue.indexOf(waiter)
        if (at >= 0) this.queue.splice(at, 1)
        this.renumber()
        reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
      }
      signal?.addEventListener("abort", waiter.onAbort, { once: true })
      this.queue.push(waiter)
      options.onWait?.(this.active - this.slots + this.queue.length)
    })
  }

  private take(waited: boolean): SlotTicket {
    this.active += 1
    let done = false
    return { waited, release: () => { if (done) return; done = true; this.active -= 1; this.next() } }
  }

  private next(): void {
    while (this.active < this.slots && this.queue.length) {
      const waiter = this.queue.shift()!
      if (waiter.onAbort) waiter.signal?.removeEventListener("abort", waiter.onAbort)
      waiter.resolve(this.take(true))
    }
    this.renumber()
  }

  /** The ones still waiting hear how many are in front of them. */
  private renumber(): void {
    this.queue.forEach((waiter, index) => waiter.notify?.(this.active - this.slots + index + 1))
  }
}

const gates = new Map<string, Gate>()

/** The gate of a server: one per address, sized by the slots the server says it has. */
export function slotGate(key: string, slots: number): Gate {
  const size = Math.max(1, Math.floor(slots))
  let gate = gates.get(key)
  if (!gate || gate.slots !== size) {
    // A resized gate starts empty: a server restarted with another -np. Requests in flight finish on the old one.
    gate = new Gate(size)
    gates.set(key, gate)
  }
  return gate
}

export function resetSlotGatesForTests(): void { gates.clear() }

/** What the queue reports to the turn. */
export interface SlotQueueEvents {
  /** The request waits; `ahead` requests are in front of it (the one running counts). Called again as the line moves. */
  onWait?: (ahead: number) => void
  /** The wait is over and the request goes out (only after an `onWait`). */
  onStart?: () => void
  /** The prompt speed (tokens/s) the server reported for a request that read a real prompt (llama.cpp `timings`). */
  onPrefillRate?: (tokensPerSecond: number) => void
}

/** `fetcher` that goes through the server's gate. Pass `slots` null/undefined when the server does not limit itself: the fetcher is returned as is. */
export function withSlotQueue(fetcher: typeof fetch, options: { key: string; slots: number | null | undefined } & SlotQueueEvents): typeof fetch {
  if (!options.slots || options.slots < 1) return fetcher
  const gate = slotGate(options.key, options.slots)
  return (async (input: any, init?: any) => {
    const signal = init?.signal as AbortSignal | undefined
    const ticket = await gate.acquire({ signal, onWait: options.onWait })
    if (ticket.waited) options.onStart?.()
    let response: Response
    try { response = await fetcher(input, init) } catch (error) { ticket.release(); throw error }
    if (!response.body) { ticket.release(); return response }
    const reader = response.body.getReader()
    const decoder = options.onPrefillRate ? new TextDecoder() : null
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read()
          if (done) { ticket.release(); controller.close(); return }
          if (decoder && value) {
            // llama.cpp ends the answer with `timings`: the real prompt speed of this server, measured on a prompt that was not cached.
            const chunk = decoder.decode(value, { stream: true })
            if (chunk.includes("prompt_per_second")) {
              const found = /"prompt_n":\s*(\d+)[^}]*?"prompt_per_second":\s*([\d.]+)/.exec(chunk)
              if (found && Number(found[1]) >= 500 && Number(found[2]) > 0) options.onPrefillRate?.(Number(found[2]))
            }
          }
          controller.enqueue(value)
        } catch (error) { ticket.release(); controller.error(error) }
      },
      async cancel(reason) { ticket.release(); await reader.cancel(reason).catch(() => undefined) },
    })
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  }) as typeof fetch
}
