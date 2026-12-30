/**
 * An `else` whose calls do nothing that shows: the branch has no `else` in the result. It used to keep the unexpanded calls,
 * syntax nodes included, so the logic snapshot could not be written as JSON and a project of several services failed to refresh.
 */
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { FlowStep } from "../../../../shared/structure"
import { extractProject } from "../extract/project"
import { allSteps, copyMonorepo, flowOf } from "./helpers"

const NOOP = "function log(m: string) { return m }"
const branches = (steps: readonly FlowStep[] | undefined) => allSteps(steps).filter((s): s is Extract<FlowStep, { kind: "branch" }> => s.kind === "branch")

describe("flow: an else branch without effect", () => {
  it("is left out of the branch, and the snapshot can be written", async () => {
    const { flow, logic } = await flowOf("if (c.req.query('a')) { await db.delete(items) } else { log('no') }\nreturn c.json({})", {}, NOOP)
    const b = branches(flow?.steps)[0]!
    expect(b.then.map((s) => s.kind)).toEqual(["db"])
    expect(b).not.toHaveProperty("else")
    expect(() => JSON.stringify(logic)).not.toThrow()
  })

  it("also after an exit and in a switch", async () => {
    const { flow, logic } = await flowOf(
      "if (!c.req.query('a')) return c.json({}, 400)\nelse { log('ok') }\nswitch (c.req.query('k')) { case 'x': await db.delete(items); break; default: log('other') }\nreturn c.json({})",
      {}, NOOP,
    )
    const [guard, choice] = branches(flow?.steps)
    expect(guard!.exit).toMatchObject({ status: 400 })
    expect(guard).not.toHaveProperty("else")
    expect(choice!.then.map((s) => s.kind)).toEqual(["db"])
    expect(choice).not.toHaveProperty("else")
    expect(() => JSON.stringify(logic)).not.toThrow()
  })

  it("does not fail a refresh of several services", async () => {
    const root = copyMonorepo()
    appendFileSync(join(root, "services/api/src/app.ts"), `\n${NOOP}\napp.post('/ping', async (c) => {\n  if (c.req.query('a')) { await db.delete(users) } else { log('no') }\n  return c.json({})\n})\n`)
    const result = await extractProject({ root })
    const flow = result.logic!.flows.find((f) => f.key.endsWith("POST /ping"))!
    expect(branches(flow.steps)[0]).not.toHaveProperty("else")
    expect(() => JSON.stringify(result.logic)).not.toThrow()
  })
})
