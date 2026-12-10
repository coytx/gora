import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { parseWorkflowJournal, readWorkflowAgents } from "../workflow-agents"

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }) })

const line = (event: Record<string, unknown>) => JSON.stringify(event)

function workflow(journal: string[], agentIds: string[]): string {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-agents-"))
  dirs.push(configDir)
  const dir = path.join(configDir, "projects", "-srv-home", "session-1", "subagents", "workflows", "wf_one")
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, "journal.jsonl"), journal.join("\n") + "\n")
  for (const id of agentIds) {
    fs.writeFileSync(path.join(dir, `agent-${id}.meta.json`), JSON.stringify({ model: "claude-sonnet-5-5", description: id }))
    fs.writeFileSync(path.join(dir, `agent-${id}.jsonl`), "{}\n")
  }
  return configDir
}

const started = (agentId: string, label: string, phase = "Discover") => line({ type: "started", key: `k-${agentId}`, agentId, label, phase })

describe("workflow journal", () => {
  it("settles a started agent by its later result or failure, in start order", () => {
    const agents = parseWorkflowJournal([
      line({ type: "launched" }), started("a1", "discover:a"), started("a2", "discover:b"), started("a3", "synthesis", "Synthesize"),
      line({ type: "result", agentId: "a1", result: "  found it  " }), line({ type: "failed", agentId: "a2" }), "not json",
    ].join("\n"))
    expect(agents.map((agent) => [agent.agentId, agent.label, agent.phase, agent.state, agent.output])).toEqual([
      ["a1", "discover:a", "Discover", "done", "found it"],
      ["a2", "discover:b", "Discover", "failed", null],
      ["a3", "synthesis", "Synthesize", "started", null],
    ])
  })

  it("cuts a long result", () => {
    const [agent] = parseWorkflowJournal([started("a1", "x"), line({ type: "result", agentId: "a1", result: "y".repeat(2000) })].join("\n"))
    expect(agent!.output!.length).toBeLessThanOrEqual(600)
    expect(agent!.output!.endsWith("…")).toBe(true)
  })
})

describe("readWorkflowAgents", () => {
  const journal = [started("a1", "discover:a"), started("a2", "discover:b"), line({ type: "result", agentId: "a1", result: "ok" })]

  it("reports unfinished agents as running while the process lives and the workflow wrote lately", async () => {
    const configDir = workflow(journal, ["a1", "a2"])
    const rows = await readWorkflowAgents(configDir, { alive: true })
    expect(rows.map((row) => [row.agentId, row.status, row.workflowId, row.model])).toEqual(expect.arrayContaining([
      ["a1", "done", "wf_one", "claude-sonnet-5-5"],
      ["a2", "running", "wf_one", "claude-sonnet-5-5"],
    ]))
    expect(rows.find((row) => row.agentId === "a2")!.finishedAt).toBeNull()
    expect(rows.find((row) => row.agentId === "a1")!.finishedAt).not.toBeNull()
  })

  it("never revives an old unfinished workflow because some process of the chat is alive", async () => {
    const configDir = workflow(journal, ["a1", "a2"])
    const later = Date.now() + 10 * 60_000
    expect((await readWorkflowAgents(configDir, { alive: true, now: later })).find((row) => row.agentId === "a2")!.status).toBe("interrupted")
  })

  it("does not call a just-written workflow running without a live process", async () => {
    const configDir = workflow(journal, ["a1", "a2"])
    expect((await readWorkflowAgents(configDir, { alive: false })).find((row) => row.agentId === "a2")!.status).toBe("interrupted")
  })

  it("reads only the newest workflow directories", async () => {
    const configDir = workflow(journal, ["a1", "a2"])
    const root = path.join(configDir, "projects", "-srv-home", "session-1", "subagents", "workflows")
    for (let i = 0; i < 20; i++) {
      const dir = path.join(root, `wf_old${i}`)
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, "journal.jsonl"), started(`o${i}`, `old${i}`) + "\n")
    }
    const rows = await readWorkflowAgents(configDir, { alive: false })
    expect(new Set(rows.map((row) => row.workflowId)).size).toBeLessThanOrEqual(12)
  })

  it("is empty for a config dir without workflows", async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "wf-agents-"))
    dirs.push(configDir)
    expect(await readWorkflowAgents(configDir, { alive: true })).toEqual([])
    expect(await readWorkflowAgents(path.join(configDir, "missing"), { alive: true })).toEqual([])
  })
})
