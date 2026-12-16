import { describe, expect, it } from "vitest"
import { buildBranchRows, isTaskBranch, type PickerBranch } from "./branch-picker-rows"

const b = (name: string, isDefault = false, type: "local" | "remote" = "local"): PickerBranch => ({
  name, type, isDefault, committedAt: null,
})
const names = (rows: ReturnType<typeof buildBranchRows>) =>
  rows.map((r) => (r.kind === "group" ? `#${r.count}${r.open ? "+" : ""}` : r.branch.name))

describe("branch picker rows", () => {
  const all = [b("above-echidna-3d03ab"), b("zeta"), b("main", true), b("alpha"), b("feat-work"), b("calm-otter-00ff12")]
  const base = { checkedOut: { "feat-work": "/wt" }, search: "", selected: null, groupOpen: false }

  it("recognises task branch names", () => {
    expect(isTaskBranch("above-echidna-3d03ab")).toBe(true)
    expect(isTaskBranch("fix/branch-picker-jump")).toBe(false)
    expect(isTaskBranch("main")).toBe(false)
  })

  it("puts default and open-work branches first, tasks collapsed", () => {
    expect(names(buildBranchRows(all, base))).toEqual(["main", "feat-work", "zeta", "alpha", "#2"])
  })

  it("expands the group on demand, on search and for the selected branch", () => {
    expect(names(buildBranchRows(all, { ...base, groupOpen: true })).slice(-3)).toEqual(["#2+", "above-echidna-3d03ab", "calm-otter-00ff12"])
    expect(names(buildBranchRows(all, { ...base, search: "echidna" }))).toEqual(["#1+", "above-echidna-3d03ab"])
    expect(names(buildBranchRows(all, { ...base, selected: "calm-otter-00ff12" }))).toContain("calm-otter-00ff12")
  })
})
