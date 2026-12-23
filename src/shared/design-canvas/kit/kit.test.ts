import { describe, expect, it } from "vitest"
import { compactTree, expandScene, reKit, splitKitEdits, type CompactCtx, type ExpandCtx } from "../compact"
import { checkBoard } from "../check"
import { emptyDocument, type CanvasDocument, type CanvasNode } from "../model"
import { ensureKit, isKitId, kitCatalog, kitIdsUsed, kitPropKeys, makeCompHook, makeCompPrint, KIT_MACRO_NAMES } from "./index"
import { KIT_USAGE } from "./catalog"
import { DEFAULT_TOKEN_KEYS } from "../tokens"
import { KIT_SHOWCASE, kitShowcaseBoards } from "./showcase"

const doc = (): CanvasDocument => emptyDocument()
const ctxFor = (d: CanvasDocument): ExpandCtx & { hookOnly: true } => {
  const used = new Set<string>()
  let n = 0
  const none = { find: () => null }
  return { hookOnly: true, newId: (p) => { let id: string; do { id = `${p}${++n}` } while (used.has(id)); used.add(id); return id }, claimId: (id) => { used.add(id); return id }, comp: makeCompHook(none), vars: DEFAULT_TOKEN_KEYS }
}
const ALL = ["kit:Button", "kit:Button-secondary", "kit:Button-ghost", "kit:Button-danger", "kit:Input", "kit:Chip", "kit:Chip-on", "kit:ListRow", "kit:Badge", "kit:Divider", "kit:Avatar", "kit:Icon"]

describe("the Gora kit", () => {
  it("every component expands without errors or warnings and is a COMPONENT root with explicit ids", () => {
    const d = doc()
    expect(ensureKit(d, ALL)).toEqual(ALL)
    expect(d.boards.map((b) => b.header.id)).toEqual(ALL)
    for (const b of d.boards) {
      expect(b.nodes[0]).toMatchObject({ id: b.header.id, type: "COMPONENT" })
      expect(b.header.page).toBe("kit")
      expect(new Set(b.nodes.map((n) => n.id)).size).toBe(b.nodes.length)
    }
    expect(d.index.pages.map((p) => p.id)).toEqual(["kit"])
    expect(Object.keys(d.components)).toHaveLength(ALL.length)
    expect(ensureKit(d, ALL)).toEqual([])
  })
  it("a component written twice is not duplicated; the ids used are found in the nodes", () => {
    // the first generation (instances of the components of the kit page) is still placed with `inst`, and `comp Icon` is one
    const r = expandScene(`frame #s 390x800 col\n  inst comp=kit:Button\n  inst comp=kit:Button-danger\n  inst comp=kit:Chip-on\n  comp Icon icon=home`, ctxFor(doc()))
    expect(r.errors).toEqual([])
    expect(kitIdsUsed(r.nodes).sort()).toEqual(["kit:Button", "kit:Button-danger", "kit:Chip-on", "kit:Icon"])
    expect(isKitId("kit:Badge")).toBe(true)
    expect(isKitId("x")).toBe(false)
  })
  it("a wrong kind or a missing icon is an error with the choices", () => {
    const r = expandScene(`frame #s 390x800 col\n  comp Button kind=huge\n  comp Icon`, ctxFor(doc()))
    expect(r.errors.map((e) => e.message)).toEqual(["Button: kind=huge does not exist", "Icon needs icon=<name>"])
    expect(r.errors[0]!.hint).toMatch(/secondary, ghost, danger/)
    expect(r.errors[1]!.hint).toMatch(/home/)
  })
  it("macros: Card keeps its children, AppBar and TabBar bring theirs; keys of the line go to the frame", () => {
    const r = expandScene(`frame #s 390x800 col\n  comp Card gap=4 fill=$surface\n    text "Внутри"\n  comp AppBar title="Заказы" back actions=search,plus\n  comp TabBar items=home:Главная,user:Профиль active=0`, ctxFor(doc()))
    expect(r.errors).toEqual([])
    const by = (name: string) => r.nodes.filter((n) => n.name === name)
    expect(by("Card")[0]).toMatchObject({ itemSpacing: 4, fills: [{ type: "SOLID", color: "$surface" }], layoutMode: "VERTICAL" })
    expect(r.nodes.find((n) => n.characters === "Внутри")!.p).toBe(by("Card")[0]!.id)
    expect(by("Back")).toHaveLength(1)
    expect(by("Back")[0]).toMatchObject({ w: 44, h: 44, gora: { role: "button" } })
    expect(by("search").filter((n) => n.type === "FRAME" && n.w === 44)).toHaveLength(1)
    expect(r.nodes.filter((n) => n.gora?.role === "tab")).toHaveLength(2)
    expect(r.warnings.filter((w) => /unknown key/.test(w.message))).toEqual([])
  })
  it("a macro prints back as the one line it was written as, and the line expands to the same nodes", () => {
    const ctx = ctxFor(doc())
    const lk = { nameOf: (id: string) => (isKitId(id) ? id.slice(4) : null), childName: () => null }
    const cctx: CompactCtx = { comp: ctx.comp, compPrint: makeCompPrint(lk) }
    const scene = `frame #s 390x800 col\n  comp Input #in1 label="Email" value="a@b.ru" error="Нет такого"\n  comp ListRow #lr1 "Багет" sub="от 90" meta="90 ₽" icon=folder chev\n  comp Chip #c1 "Все" on\n  comp Button #b1 "Go" kind=ghost w=hug\n  comp Icon #ic1 icon=home c=$accent size=20\n  comp Card #card1 kind=flat\n    text #in-card "Внутри"\n    comp Badge #bd "2"`
    const r = expandScene(scene, ctx)
    expect(r.errors).toEqual([])
    const printed = compactTree(r.nodes, cctx)
    for (const line of ['comp Input #in1 label=Email value=a@b.ru error="Нет такого"', 'comp ListRow #lr1 "Багет" sub="от 90" meta="90 ₽" icon=folder chev', 'comp Chip #c1 "Все" on', 'comp Button #b1 "Go" kind=ghost w=hug', "comp Card #card1 kind=flat", '    comp Badge #bd "2"']) expect(printed.split("\n")).toContain(line.startsWith("    ") ? `  ${line.trim()}`.replace(/^ {2}/, "    ") : `  ${line}`)
    expect(printed).not.toMatch(/raw=/)
    expect(printed).toMatch(/comp Icon #ic1/)
    expect(printed).toMatch(/^ {4}text #in-card "Внутри"/m)
    const again = expandScene(printed, ctxFor(doc()))
    expect(again.errors).toEqual([])
    const strip = (ns: CanvasNode[]) => ns.map((n) => ({ ...n, id: undefined, p: undefined }))
    expect(strip(again.nodes).length).toBe(r.nodes.length)
    expect(compactTree(again.nodes, cctx)).toBe(printed)
  })
  it("fields set on the element later (a link, a bind, a width, a move) follow its call; the call stays one line", () => {
    const ctx = ctxFor(doc())
    const r = expandScene(`frame #s 390x800 col\n  comp Button #b "Ok" kind=secondary`, ctx)
    const edited = r.nodes.map((n) => (n.id === "b" ? { ...n, layoutSizingHorizontal: "FILL" as const, gora: { ...n.gora, bind: "POST /api/x" } } : n))
    const printed = compactTree(edited, { comp: ctx.comp })
    expect(printed.split("\n")).toHaveLength(2)
    expect(printed).toMatch(/^ {2}comp Button #b "Ok" kind=secondary .*w=fill/m)
    expect(printed).toMatch(/bind="POST \/api\/x"/)
    const again = expandScene(printed, ctxFor(doc()))
    expect(again.errors).toEqual([])
    expect(again.nodes[1]).toMatchObject({ layoutSizingHorizontal: "FILL", gora: { bind: "POST /api/x", role: "button" } })
  })
  it("an element edited by hand prints as its nodes, and a macro keeps its own children under the line", () => {
    const ctx = ctxFor(doc())
    const r = expandScene(`frame #s 390x800 col\n  comp Badge #bd "2"`, ctx)
    const edited = r.nodes.map((n) => (n.type === "TEXT" ? { ...n, characters: "9" } : n))
    const printed = compactTree(edited, { comp: ctx.comp })
    expect(printed).toContain("frame #bd")
    expect(printed).not.toMatch(/gora=|raw=/)
  })
  it("set on an element changes its call and expands it again in place; the children are kept", () => {
    const ctx = ctxFor(doc())
    const cctx: CompactCtx = { comp: ctx.comp }
    const r = expandScene(`frame #s 390x800 col\n  comp Card #card1\n    text #inner "Внутри"\n  comp ListRow #lr "Склад" icon=folder`, ctx)
    expect(kitPropKeys("ListRow")).toContain("icon")
    const split = splitKitEdits('icon=bell title="Склады" w=fill', kitPropKeys("ListRow")!)
    expect(split.edits).toEqual([["icon", "bell"], ["title", "Склады"]])
    expect(split.rest).toBe("w=fill")
    const out = reKit(r.nodes, "lr", split.edits, { ...ctx, ...cctx }, { type: "FRAME", layout: "VERTICAL" })!
    expect(out.errors).toEqual([])
    expect(compactTree(out.nodes, cctx)).toContain('comp ListRow #lr "Склады" icon=bell')
    expect(out.nodes.some((n) => n.type === "TEXT" && n.characters === "Склады")).toBe(true)
    const card = reKit(r.nodes, "card1", [["kind", "raised"]], { ...ctx, ...cctx }, { type: "FRAME", layout: "VERTICAL" })!
    expect(card.nodes.find((n) => n.id === "inner")?.p).toBe("card1")
    expect(card.nodes.find((n) => n.id === "card1")?.effects?.length).toBeGreaterThan(0)
  })
  it("states are keys or flags and change what is drawn", () => {
    const r = expandScene(`frame #s 390x800 col\n  comp Button #b1 "A" disabled\n  comp Button #b2 "B" state=pressed\n  comp Button #b3 "C" wide icon=plus size=l kind=secondary\n  comp ListRow #l1 "Row" selected\n  comp Input #i1 label=X focus\n  comp Input #i2 label=Y error="Плохо"`, ctxFor(doc()))
    expect(r.errors).toEqual([])
    const n = (id: string) => r.nodes.find((x) => x.id === id)!
    expect(n("b1").opacity).toBe(0.4)
    expect(n("b2").opacity).toBe(0.82)
    expect(n("b3")).toMatchObject({ layoutSizingHorizontal: "FILL", h: 56 })
    expect(n("l1").fills).toEqual([{ type: "SOLID", color: "$accentSoft" }])
    expect(r.nodes.find((x) => x.p === "i1" && x.name === "Field")!.strokes).toEqual([{ type: "SOLID", color: "$accent" }])
  })
  it("a Button of the kit is full width with `wide`, a ListRow is a plain edge-to-edge row, a TabBar centres its labels", () => {
    const r = expandScene(`frame #s 390x800 col\n  comp Button "Go" wide\n  comp ListRow "Строка" sub=x\n  comp TabBar items=home:Главная,search:Поиск,user:Я active=1`, ctxFor(doc()))
    expect(r.errors).toEqual([])
    expect(r.nodes.find((n) => n.name === "Button")).toMatchObject({ layoutSizingHorizontal: "FILL", gora: { role: "button" } })
    const row = r.nodes.find((n) => n.name === "ListRow")!
    expect(row.cornerRadius).toBeUndefined()
    expect(row.strokes).toBeUndefined()
    expect(row.layoutSizingHorizontal).toBe("FILL")
    const labels = r.nodes.filter((n) => n.type === "TEXT" && ["Главная", "Поиск", "Я"].includes(String(n.characters)))
    expect(labels.every((n) => n.style?.textAlignHorizontal === "CENTER")).toBe(true)
    expect(labels.map((n) => n.opacity)).toEqual([undefined, undefined, undefined])
    const one = expandScene(`frame #s 390x800 col\n  comp TabBar items=home:Главная,search:Поиск,user:Я active=1 labels=active`, ctxFor(doc()))
    expect(one.nodes.filter((n) => n.type === "TEXT").map((n) => n.opacity)).toEqual([0, undefined, 0])
  })
  it("on a page for a mouse the controls come in the desktop size, on a phone in the size for a finger, and the line keeps saying so", () => {
    const at = (w: number) => expandScene(`frame #s ${w}x800 col\n  comp Segmented items="День,Неделя" active=1\n  comp Tabs items="Обзор,Новости:12" active=0\n  comp Button "Ответить"`, ctxFor(doc()))
    const h = (r: ReturnType<typeof at>, name: string) => r.nodes.find((n) => n.name === name)!.h
    const web = at(1200), phone = at(390)
    expect([...web.errors, ...phone.errors]).toEqual([])
    expect(["Segmented", "Pill", "Tabs", "Button"].map((x) => h(web, x))).toEqual([36, 30, 40, 36])
    expect(["Segmented", "Pill", "Tabs", "Button"].map((x) => h(phone, x))).toEqual([44, 36, 48, 48])
    expect(web.nodes.find((n) => n.name === "Button")!.gora!.kit).toMatch(/ web$/)
    expect(web.nodes.filter((n) => n.name === "Pill").map((n) => n.fills ?? [])).toEqual([[], [{ type: "SOLID", color: "$raised" }]])
    expect(compactTree(web.nodes, { comp: ctxFor(doc()).comp } as never)).toMatch(/comp Button #\S+ "Ответить" web/)
  })
  it("Screen: the lines go into the body, overlays and the Fab on top, the tab bar at the bottom", () => {
    const r = expandScene(`comp Screen "Чаты" tabs=home:Главная,message:Чаты active=1 fab=plus\n  comp ListRow "Один"\n  comp Sheet "Меню"\n    comp ListRow "Закрепить"`, ctxFor(doc()))
    expect(r.errors).toEqual([])
    const body = r.nodes.find((n) => n.name === "Body")!
    const root = r.nodes[0]!
    expect(root).toMatchObject({ w: 390, h: 844, name: "Screen" })
    expect(r.nodes.find((n) => n.name === "ListRow" && n.p === body.id)).toBeTruthy()
    const sheet = r.nodes.find((n) => n.name === "Sheet")!
    expect(sheet.p).toBe(root.id)
    expect(sheet.layoutPositioning).toBe("ABSOLUTE")
    const order = r.nodes.filter((n) => n.p === root.id).map((n) => n.name)
    expect(order).toEqual(["AppBar", "Body", "TabBar", "Fab", "Sheet"])
    expect(r.nodes.find((n) => n.name === "Fab")).toMatchObject({ layoutPositioning: "ABSOLUTE", x: 318 })
  })
  it("every scene of the showcase expands without an error or a warning, and every component has a line in the catalog", () => {
    for (const sc of KIT_SHOWCASE) {
      const r = expandScene(sc.scene, ctxFor(doc()))
      expect(r.errors, sc.id).toEqual([])
      expect(r.warnings.filter((w) => !/not drawn yet/.test(w.message)), sc.id).toEqual([])
    }
    for (const n of KIT_MACRO_NAMES) expect(KIT_USAGE[n], n).toBeTruthy()
    const cat = kitCatalog()
    expect(Object.keys(cat.components)).toEqual([...KIT_MACRO_NAMES])
    expect(cat.icons).toMatch(/home/)
    expect(JSON.stringify(cat).length).toBeLessThan(9600)
  })
  it("the showcase passes the checks that need no browser (tokens, icons, references)", () => {
    const d = doc()
    d.boards.push(...kitShowcaseBoards())
    for (const b of d.boards) expect(checkBoard({ board: b, doc: d }).filter((i) => i.severity === "error"), b.header.id).toEqual([])
  })
  it("a long text does not break an element: every component expands with a 200-letter text", () => {
    const long = "Очень длинный текст ".repeat(10)
    const lines = KIT_MACRO_NAMES.filter((n) => !["Screen", "Sheet", "Dialog", "Fab", "IconButton", "Skeleton", "Divider", "StatusDot", "TabBar", "Segmented", "Tabs", "Bubble"].includes(n)).map((n) => `  comp ${n} ${JSON.stringify(long)}${n === "Avatar" ? "" : ""}`)
    const r = expandScene(`frame #s 390x800 col\n${lines.join("\n")}`, ctxFor(doc()))
    expect(r.errors).toEqual([])
  })
})
