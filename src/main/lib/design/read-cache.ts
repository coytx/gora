/** What the polled reads of «Схема» share: one reading at a time per working copy, and a short fingerprint of an answer. */
import { createHash } from "node:crypto"

const forgetters: Array<(root: string) => void> = []

/** Callers that ask while a reading of `root` runs get that reading; nothing is kept once it ends. */
export function sharedReading<T>(read: (root: string) => Promise<T>): (root: string) => Promise<T> {
  const running = new Map<string, Promise<T>>()
  forgetters.push((root) => running.delete(root))
  return (root) => {
    let p = running.get(root)
    if (!p) {
      p = read(root)
      running.set(root, p)
      const own = p
      const done = () => { if (running.get(root) === own) running.delete(root) }
      own.then(done, done)
    }
    return p
  }
}

/** After a write: a reading that started before it must not answer a later question. */
export const forgetReadings = (root: string): void => { for (const f of forgetters) f(root) }

/** A small least-recently-used map. */
export function remember<V>(map: Map<string, V>, key: string, value: V, max: number): V {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value as string)
  return value
}

const revs = new WeakMap<object, string>()
export function revOf(value: object): string {
  let rev = revs.get(value)
  if (rev === undefined) revs.set(value, (rev = createHash("sha1").update(JSON.stringify(value)).digest("base64url")))
  return rev
}

/** `revOnly` asks only whether the answer changed: the client polls that and fetches the body when the fingerprint differs. */
export const revAnswer = <T extends object>(value: T, revOnly: boolean | undefined): T =>
  revOnly ? ({ rev: revOf(value) } as unknown as T) : value
