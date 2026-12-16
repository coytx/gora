export interface PickerBranch {
  name: string
  type: "local" | "remote"
  isDefault: boolean
  committedAt: string | null
}

export type PickerRow<B extends PickerBranch = PickerBranch> =
  | { kind: "branch"; branch: B }
  | { kind: "group"; count: number; open: boolean }

/** Auto-generated task branch: «above-echidna-3d03ab» (two words and a hex tail). */
const TASK_BRANCH_RE = /^[a-z]+-[a-z]+-[0-9a-f]{6}$/

export function isTaskBranch(name: string): boolean {
  return TASK_BRANCH_RE.test(name)
}

/**
 * Flat row list for the branch picker: default branch and branches with open
 * work (checked out in a worktree) first, then the other named branches, then
 * a collapsible «task branches» group. A search or the selected branch
 * expands the group, so a match is never hidden.
 */
export function buildBranchRows<B extends PickerBranch>(
  branches: B[],
  opts: {
    checkedOut: Record<string, string>
    search: string
    selected: string | null
    groupOpen: boolean
  },
): PickerRow<B>[] {
  const q = opts.search.trim().toLowerCase()
  const list = q ? branches.filter((b) => b.name.toLowerCase().includes(q)) : branches
  const rank = (b: B) => (b.isDefault ? 0 : 1)
  const pinned: B[] = []
  const named: B[] = []
  const tasks: B[] = []
  for (const b of list) {
    if (b.isDefault || opts.checkedOut[b.name]) pinned.push(b)
    else if (isTaskBranch(b.name) && b.name !== opts.selected) tasks.push(b)
    else named.push(b)
  }
  pinned.sort((a, b) => rank(a) - rank(b))
  const rows: PickerRow<B>[] = [...pinned, ...named].map((branch) => ({ kind: "branch", branch }))
  if (tasks.length > 0) {
    const open = opts.groupOpen || q.length > 0
    rows.push({ kind: "group", count: tasks.length, open })
    if (open) for (const branch of tasks) rows.push({ kind: "branch", branch })
  }
  return rows
}
