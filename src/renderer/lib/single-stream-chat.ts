import { Chat } from "@ai-sdk/react"
import type { UIMessage } from "ai"

/** What the SDK keeps private and this class has to reach. */
interface Internals<M> {
  activeResponse?: unknown
  state: { messages: M[]; pushMessage: (message: M) => void; replaceMessage: (index: number, message: M) => void }
}

/**
 * The SDK's Chat, safe when two responses overlap. It writes a response by looking at the LAST message only: another id there
 * means "push". Two live streams of one chat (a send while a resume was still connecting, a stop followed at once by the next
 * turn) then pushed a new copy of their message on every chunk: thousands of rows, gigabytes of memory, a dead window.
 *
 *  - a message whose id is already in the list is replaced where it stands, never added again;
 *  - a resume that connected only after another response had started is dropped: that one already shows the run.
 *
 * The transport handed in stays the chat's transport, the same object: a wrapper around it hid the engine of the chat, and every
 * chat that is not on Claude was then rebuilt on each render until the window gave up ("Too many re-renders").
 */
export class SingleStreamChat<M extends UIMessage = UIMessage> extends Chat<M> {
  constructor(init: ConstructorParameters<typeof Chat<M>>[0]) {
    const own: { chat?: Internals<M> } = {}
    const transport = init.transport
    // The transport object itself is kept (the app reads the chat's engine and its cleanup from it): only its resume is guarded.
    if (transport) {
      const resume = transport.reconnectToStream.bind(transport)
      transport.reconnectToStream = async (options) => {
        const stream = await resume(options)
        if (!stream || !own.chat?.activeResponse) return stream
        void stream.cancel().catch(() => { /* already closed */ })
        return null
      }
    }
    super(init)
    const inner = this as unknown as Internals<M>
    own.chat = inner
    const push = inner.state.pushMessage
    inner.state.pushMessage = (message) => {
      const at = inner.state.messages.findIndex((m) => m.id === message.id)
      if (at < 0) push(message)
      else inner.state.replaceMessage(at, message)
    }
  }
}
