import { describe, expect, it } from "vitest"
import { arrangeSections, placeInSection, placeNewBoard, sectionAt, sectionFrames, sectionNameOf, sectionsFor, tidySection, type Placement, type SectionBoard } from "./sections"

const pc = (n: string, x: number, more: Partial<SectionBoard> = {}): SectionBoard => ({ id: `${n}w`, name: `${n} · компьютер`, x, y: 0, w: 1440, h: 3000, screen: `screen:web/${n}`, ...more })
const phone = (n: string, x: number, more: Partial<SectionBoard> = {}): SectionBoard => ({ id: `${n}m`, name: `${n} · телефон`, x, y: 0, w: 390, h: 4500, screen: `screen:web/${n}`, ...more })
const apply = (boards: SectionBoard[], moves: Placement[]): SectionBoard[] => { const m = new Map(moves.map((x) => [x.id, x])); return boards.map((b) => { const p = m.get(b.id); return p ? { ...b, x: p.x, y: p.y, section: p.section === undefined ? b.section : p.section ?? undefined } : b }) }
const cross = (boards: SectionBoard[]): string[] => {
  const f = [...sectionFrames(boards)], out: string[] = []
  f.forEach(([a, p], i) => f.slice(i + 1).forEach(([b, q]) => { if (p.x < q.x + q.w && q.x < p.x + p.w && p.y < q.y + q.h && q.y < p.y + p.h) out.push(`${a}×${b}`) }))
  return out
}

describe("sections of the canvas", () => {
  it("names a screen without its size and version", () => {
    expect(sectionNameOf("Главная · компьютер")).toBe("Главная")
    expect(sectionNameOf("Каталог · фильтры · телефон (v2)")).toBe("Каталог · фильтры")
    expect(sectionNameOf("Блог: рубрики · мобильная версия")).toBe("Блог: рубрики")
    expect(sectionNameOf("Login — Desktop")).toBe("Login")
    expect(sectionNameOf("Телефон")).toBe("Телефон")
  })

  it("puts the computer and the phone of one screen together, other screens apart, and nothing lies on anything", () => {
    const names = ["Главная", "Каталог", "Корзина", "Отзывы", "Вход", "Блог"]
    // one endless row, a pair torn apart, two boards on the same spot: what a real page looked like
    const row = names.flatMap((n, i) => [pc(n, i * 2000), phone(n, i === 2 ? 90_000 : i * 2000)])
    const done = apply(row, arrangeSections(row))
    expect([...sectionFrames(done).keys()]).toEqual(names)
    for (const n of names) expect(done.filter((b) => b.section === n).map((b) => b.id)).toEqual([`${n}w`, `${n}m`])
    expect(cross(done)).toEqual([])
    const wide = done.find((b) => b.id === "Корзинаw")!, small = done.find((b) => b.id === "Корзинаm")!
    expect(small.y).toBe(wide.y)
    expect(small.x).toBeGreaterThan(wide.x + wide.w)
    // several rows, not one
    expect(new Set(done.map((b) => b.y)).size).toBeGreaterThan(1)
    // and it is settled: asked again it moves nothing
    expect(arrangeSections(done)).toEqual([])
  })

  it("keeps the owner's own sections, adds a size drawn later to the section of its screen, and tells two screens of one name apart", () => {
    const boards = [pc("Главная", 0, { section: "Лендинг" }), phone("Главная", 5000), pc("Вход", 9000), { ...pc("Вход", 12000), id: "x", screen: "screen:crm/login" }]
    const s = sectionsFor(boards)
    expect(s.get("Главнаяm")).toBe("Лендинг")
    expect([s.get("Входw"), s.get("x")].sort()).toEqual(["Вход", "Вход 2"])
  })

  it("a dropped board joins the section under it, stays in its own while it touches it, and leaves it when carried away", () => {
    const b = apply([pc("A", 0), phone("A", 0), pc("B", 0)], arrangeSections([pc("A", 0), phone("A", 0), pc("B", 0)]))
    const f = sectionFrames(b), m = b.find((x) => x.id === "Am")!
    expect(sectionAt(b, { ...m, x: f.get("B")!.x + 200, y: f.get("B")!.y + 300 })).toBe("B")
    expect(sectionAt(b, { ...m, x: m.x + 60 })).toBe("A")
    expect(sectionAt(b, { ...m, x: -9000, y: -9000 })).toBeNull()
    // the only board of a section takes it along
    expect(sectionAt(b, { ...b.find((x) => x.id === "Bw")!, x: -9000, y: -9000 })).toBe("B")
  })

  it("a board put into a section stands beside the others and the row makes room", () => {
    const start = [pc("A", 0), pc("B", 100), pc("C", 200)]
    const b = [...apply(start, arrangeSections(start)), phone("D", 60_000)]
    const done = apply(b, placeInSection(b, "Dm", "A"))
    expect(done.find((x) => x.id === "Dm")!.section).toBe("A")
    expect(cross(done)).toEqual([])
  })

  it("one section can be put in order alone", () => {
    const b = apply([pc("A", 0), phone("A", 0), pc("B", 0)], arrangeSections([pc("A", 0), phone("A", 0), pc("B", 0)])).map((x) => (x.id === "Am" ? { ...x, x: x.x - 5000, y: x.y + 40 } : x))
    const done = apply(b, tidySection(b, "A"))
    const [w, m] = ["Aw", "Am"].map((id) => done.find((x) => x.id === id)!)
    expect(m!.y).toBe(w!.y)
    expect(m!.x).toBe(w!.x + 1440 + 96)
    expect(tidySection(done, "A")).toEqual([])
  })

  it("an agent's new board: a fresh page starts with sections, the second size joins, a page without sections goes on as a row", () => {
    let page: SectionBoard[] = []
    for (const b of [pc("A", 0), pc("B", 0), phone("A", 0), phone("B", 0), pc("C", 0)]) {
      const at = placeNewBoard(page, b)
      page = [...apply(page, at.moves), { ...b, x: at.x, y: at.y, section: at.section }]
    }
    expect([...sectionFrames(page).keys()]).toEqual(["A", "B", "C"])
    expect(cross(page)).toEqual([])
    expect(placeNewBoard([pc("A", 0)], pc("B", 0))).toEqual({ x: 1520, y: 0, moves: [] })
  })
})
