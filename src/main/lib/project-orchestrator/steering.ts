/**
 * Steering: how a correction from the owner / the main chat reaches a running task. By default it is queued and read when
 * the current turn ends: the running tool call (a build, a Bash wait) is not killed and the work already done is not
 * replayed. Interrupting is an explicit choice (`delivery: "interrupt"`), or the only way through when the turn is not
 * running anything but waits for an answer (a question card would never end the turn by itself).
 */
import { questionBroker } from "./question-broker"
import type { TaskMessageDelivery } from "./runner"

export function defaultSteerDelivery(taskId: string, pending: (taskId: string) => ReadonlyArray<unknown> = (id) => questionBroker.pending({ taskId: id })): TaskMessageDelivery {
  return pending(taskId).length > 0 ? "interrupt" : "after_turn"
}
