import { expect, it, vi } from "vitest"

vi.mock("../../../../lib/trpc", () => ({ trpc: {} }))

import { pickerModels } from "../model-api-section"

it("the picker keeps the chosen models in sight, even one that is gone, and caps a long list", () => {
  const models = Array.from({ length: 60 }, (_, i) => ({ id: `openai:x/m${i}`, name: `Model ${i}`, available: true }))
  const { shown, more } = pickerModels(models, ["openai:x/m59", "codex/gone"], "")
  expect(shown.slice(0, 3).map((m) => [m.id, m.available])).toEqual([["openai:x/m59", true], ["codex/gone", false], ["openai:x/m0", true]])
  expect(more).toBe(19)
  expect(pickerModels(models, [], "model 42")).toMatchObject({ shown: [{ id: "openai:x/m42" }], more: 0 })
})
