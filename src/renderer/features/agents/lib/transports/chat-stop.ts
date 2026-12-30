/** A transport that can stop a stream its Chat holds no abort signal for (RunChatTransport). */
interface StoppableTransport {
  stopViewer(): boolean
}

function isStoppable(transport: unknown): transport is StoppableTransport {
  return typeof (transport as Partial<StoppableTransport> | null)?.stopViewer === "function"
}

const intents = new Map<string, boolean>()

/**
 * A Stop that says why, for `runs.cancel` (the main chat's helpers): `keepHelpers` true when a message takes the turn's
 * place, false for the owner's Stop. `stop` aborts the stream before it first yields, so the intent is read right there.
 */
export function stopKeepingHelpers(subChatId: string, keepHelpers: boolean, stop: () => Promise<void>): Promise<void> {
  intents.set(subChatId, keepHelpers)
  try { return stop() } finally { intents.delete(subChatId) }
}

export const stopIntent = (subChatId: string): boolean | undefined => intents.get(subChatId)

/**
 * Route the Chat's Stop through its transport as well.
 *
 * The AI SDK's `stop()` aborts only the signal it handed `sendMessages`. A
 * stream from `reconnectToStream` (the desktop resumed a run after a reload or
 * reinstall) gets none, so Stop did nothing: the run went on, the Chat stayed
 * streaming, and the next send waited out the 30 s ready timeout. With this,
 * Stop on such a stream cancels the run and closes the stream at once; on a
 * sent turn the transport has nothing to do and the signal works as before.
 *
 * `transport` returns the transport currently feeding the Chat.
 */
export function bindChatStop(chat: { stop: () => Promise<void> }, transport: () => unknown): void {
  const sdkStop = chat.stop
  chat.stop = async () => {
    const current = transport()
    if (isStoppable(current)) current.stopViewer()
    // Still streaming here (the closed stream ends asynchronously), so the SDK
    // records the abort for onFinish and goes ready once the stream has ended.
    await sdkStop()
  }
}
