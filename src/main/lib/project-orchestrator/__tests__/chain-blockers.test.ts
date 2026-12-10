import { describe, expect, it } from "vitest"
import { describeChainBlock, queuedDownstream } from "../chain-blockers"

const t = (id: string, status: string, ...deps: string[]) => ({ id, status, dependsOn: deps.map((taskId) => ({ taskId })) })

describe("queued tasks behind one task", () => {
  it("finds the queued dependents, directly and through other queued tasks, each once", () => {
    const tasks = [t("a", "needs_input"), t("b", "queued", "a"), t("c", "queued", "a"), t("d", "queued", "b", "c"), t("e", "queued", "z"), t("f", "running", "a"), t("g", "done", "a")]
    expect(queuedDownstream("a", tasks).map((task) => task.id).sort()).toEqual(["b", "c", "d"])
  })

  it("is empty when nothing waits, and never loops on a cycle", () => {
    expect(queuedDownstream("a", [t("a", "running")])).toEqual([])
    expect(queuedDownstream("a", [t("a", "needs_input", "b"), t("b", "queued", "a")]).map((task) => task.id)).toEqual(["b"])
  })

  it("describes the block in one line, or not at all", () => {
    expect(describeChainBlock(0, 30)).toBeNull()
    expect(describeChainBlock(3, 540)).toBe("blocks 3 queued tasks for 9 h; one answer releases them")
    expect(describeChainBlock(1, 45)).toBe("blocks 1 queued task for 45 min; one answer releases it")
    expect(describeChainBlock(2, 0)).toBe("blocks 2 queued tasks; one answer releases them")
  })
})
