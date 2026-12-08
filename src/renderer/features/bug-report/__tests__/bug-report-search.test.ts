import { describe, expect, it } from "vitest"
import { searchAll } from "../../search/global-search-model"

const sources = { sections: [], projects: [], chats: [], people: [], pages: [], settings: [], commands: [{ id: "report-bug", title: "Сообщить об ошибке", keywords: "баг ошибка bug report" }] }

describe("command palette entry", () => {
  it("is found by title or keyword and runs the report-bug command", () => {
    for (const query of ["сообщить", "bug", "ошибк"]) {
      const groups = searchAll(sources, query)
      expect(groups.map((g) => g.id)).toEqual(["commands"])
      expect(groups[0]!.items[0]!.ref).toEqual({ kind: "command", id: "report-bug" })
    }
    expect(searchAll(sources, "zzz")).toEqual([])
  })
})
