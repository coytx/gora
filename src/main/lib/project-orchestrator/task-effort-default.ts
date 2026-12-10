/**
 * The reasoning level a project task gets when nobody named one and the owner's Settings do not set one: the main agent says
 * how big the work is (`size`), and the harness picks the cheapest level that fits. A high level costs about 2x per model call
 * (and a bigger context) with no gain on a small edit. Pure.
 */
export const TASK_SIZES = ["small", "normal", "hard"] as const
export type TaskSize = (typeof TASK_SIZES)[number]

/** Kinds of work that are small by nature when no size is given. */
const SMALL_KINDS: ReadonlySet<string> = new Set(["docs", "bulk", "explore"])

/** small edit: medium; a normal feature: high; hard logic: xhigh; nothing known: null (the engine's own default). */
export function defaultTaskEffort(size: TaskSize | null | undefined, taskKind: string | null | undefined): "medium" | "high" | "xhigh" | null {
  if (size === "small") return "medium"
  if (size === "normal") return "high"
  if (size === "hard") return "xhigh"
  if (taskKind && SMALL_KINDS.has(taskKind.trim().toLowerCase())) return "medium"
  return null
}
