import { describe, expect, it } from "vitest"
import { helperModelFor } from "../helper-model"

describe("the model of helpers the agent named none for", () => {
  it("is Sonnet under a top model, the chat's own model otherwise", () => {
    for (const model of ["claude-fable-5-2", "fable", "claude-opus-5-6", "opus"]) expect(helperModelFor(model, {})).toBe("sonnet")
    for (const model of ["claude-sonnet-5-6", "haiku", undefined, null]) expect(helperModelFor(model, {})).toBeNull()
  })
  it("follows the server's setting", () => {
    expect(helperModelFor("fable", { GORA_HELPER_MODEL: "haiku" })).toBe("haiku")
    expect(helperModelFor("fable", { GORA_HELPER_MODEL: "inherit" })).toBeNull()
  })
})
