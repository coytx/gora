import { describe, expect, it } from "vitest"
import { deriveDeclaredDefault } from "../question-default"

const ask = (question: string, options: Array<string | [string, string]> = [], header = "Q") => [{ question, header, options: options.map((o) => (Array.isArray(o) ? { label: o[0], description: o[1] } : { label: o, description: "" })) }]

describe("the default an agent declares", () => {
  it("an explicit default wins over everything else", () => {
    expect(deriveDeclaredDefault(ask("Which one?", ["A (Recommended)", "B"]), "B")).toBe("B")
  })

  it("takes the option marked Recommended", () => {
    expect(deriveDeclaredDefault(ask("Patch the test?", ["Patch it (Recommended)", "Stop"]))).toBe("Patch it (Recommended)")
    expect(deriveDeclaredDefault(ask("Патчить?", ["Да (рекомендуется)", "Нет"]))).toBe("Да (рекомендуется)")
  })

  it("reads «Default if no answer:» from the question or an option description", () => {
    expect(deriveDeclaredDefault(ask("Which port? Default if no answer: 3001"))).toBe("3001")
    expect(deriveDeclaredDefault(ask("Port?\nMy default: use 3001."))).toBe("use 3001")
    expect(deriveDeclaredDefault(ask("Вариант?\nПо умолчанию: B"))).toBe("B")
  })

  it("maps a default that names an option to the option's label", () => {
    expect(deriveDeclaredDefault(ask("Scope? Default if no answer: edit the test.", ["Edit the test", "Stop"]))).toBe("Edit the test")
  })

  it("derives nothing for several questions, two Recommended options or no hint", () => {
    expect(deriveDeclaredDefault([...ask("One? Default if no answer: x"), ...ask("Two?")])).toBeNull()
    expect(deriveDeclaredDefault(ask("Pick", ["A (Recommended)", "B (Recommended)"]))).toBeNull()
    expect(deriveDeclaredDefault(ask("Which port?"))).toBeNull()
    expect(deriveDeclaredDefault("nonsense")).toBeNull()
  })
})
