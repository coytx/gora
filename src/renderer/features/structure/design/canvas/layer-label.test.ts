import { describe, expect, it } from "vitest"
import type { CanvasNode } from "../../../../../shared/design-canvas/model"
import { isGenericName, kitCall, layerLabels } from "./layer-label"

const node = (id: string, type: string, name: string, p: string | null, over: Record<string, unknown> = {}) => ({ n: { id, type, name, ...(p ? { p } : {}), ...over } as unknown as CanvasNode, parent: p })
const typeName = (n: CanvasNode) => `<${n.type}>`

describe("the words of a layer row", () => {
  it("reads the name and the first quoted word of a kit call", () => {
    expect(kitCall('comp Button "Войти" wide')).toEqual({ name: "Button", text: "Войти" })
    expect(kitCall("comp TabBar active=home")).toEqual({ name: "TabBar" })
    expect(kitCall('comp ListRow "Склад \\"A\\"" icon=folder')).toEqual({ name: "ListRow", text: 'Склад "A"' })
    expect(kitCall(undefined)).toBeNull()
    expect(kitCall("frame 10x10")).toBeNull()
  })

  it("knows a name a tool gave by itself from one somebody wrote", () => {
    for (const n of ["Frame", "frame 12", "Icon", "T 2", "Кадр", "Rectangle 3", ""]) expect(isGenericName(n)).toBe(true)
    for (const n of ["Шапка", "QuestionCard", "per-corner radii", "Tab bar"]) expect(isGenericName(n)).toBe(false)
  })

  it("a kit element is one row with the kit's name; a text is its words; an unnamed frame is called by what is inside", () => {
    const rows = [
      node("root", "FRAME", "Главная", null),
      node("card", "FRAME", "Frame", "root", { gora: { kit: 'comp QuestionCard "Выкатить сейчас?"' } }),
      node("card-t", "TEXT", "T 1", "card", { characters: "Выкатить сейчас?" }),
      node("bar", "FRAME", "Frame", "root", { gora: { kit: "comp TabBar active=home" } }),
      node("bar-i", "INSTANCE", "Icon", "bar", { gora: { icon: "home" } }),
      node("head", "FRAME", "Frame", "root"),
      node("head-in", "FRAME", "Frame", "head"),
      node("head-t", "TEXT", "T 2", "head-in", { characters: "Гора\nвторая строка" }),
      node("btn", "FRAME", "Frame", "root"),
      node("btn-i", "INSTANCE", "Icon", "btn", { gora: { icon: "search" } }),
      node("box", "RECTANGLE", "Rectangle", "root"),
      node("named", "FRAME", "Шапка", "root"),
    ]
    const l = layerLabels(rows, typeName)
    expect(l.get("root")).toEqual({ text: "Главная" })
    expect(l.get("card")).toEqual({ text: "QuestionCard", hint: "Выкатить сейчас?", kit: true })
    expect(l.get("bar")).toEqual({ text: "TabBar", hint: "home", kit: true })
    expect(l.get("head")).toEqual({ text: "Гора вторая строка", derived: true })
    expect(l.get("head-t")).toEqual({ text: "Гора вторая строка" })
    expect(l.get("btn")).toEqual({ text: "search", derived: true })
    expect(l.get("btn-i")).toEqual({ text: "search", derived: true })
    expect(l.get("box")).toEqual({ text: "<RECTANGLE>", derived: true })
    expect(l.get("named")).toEqual({ text: "Шапка" })
  })
})
