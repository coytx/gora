/**
 * The owner's messages that wait behind a turn of the main chat, written down: the queue is in memory, and a restart
 * (an update) must not lose what the owner typed. They are read back once at the start.
 */
import * as kv from "../db/kv"

const KEY = "hub.heldMessages"

export interface HeldMessage { clientMessageId: string; input: { subChatId: string } }

const same = (a: HeldMessage, subChatId: string, clientMessageId: string): boolean => a.input.subChatId === subChatId && a.clientMessageId === clientMessageId

/** In the order they were sent. */
export function heldMessages<T extends HeldMessage>(): T[] {
  try { return kv.getJson<T[]>(KEY) ?? [] } catch { return [] }
}

/** Writing it down never stops the message itself. */
function save(change: (list: HeldMessage[]) => HeldMessage[]): void {
  try { kv.setJson(KEY, change(heldMessages())) }
  catch (error) { console.warn("[runs] the waiting messages were not written down:", error instanceof Error ? error.message : error) }
}

export function holdMessage(body: HeldMessage): void {
  save((list) => list.some((item) => same(item, body.input.subChatId, body.clientMessageId)) ? list : [...list, body])
}

export function releaseMessage(subChatId: string, clientMessageId: string): void {
  save((list) => list.filter((item) => !same(item, subChatId, clientMessageId)))
}
