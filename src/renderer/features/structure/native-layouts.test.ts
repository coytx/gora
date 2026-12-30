// @vitest-environment jsdom
/** The main-thread layouts behind the switch: the module answers as the TypeScript does. */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import { createTranslator } from "../../../shared/i18n"
import { catalogs } from "../../../shared/i18n/catalogs"
import { loadNative } from "../../lib/native-core/load"
import { firstDifference, nativeStats, resetNativeStats } from "../../lib/native-core/report"
import { flowLayout, sequenceLayout } from "./native-layouts"
import { layoutFlow, type Tr } from "./flow-layout"
import { layoutSequence } from "./sequence-layout"

// the app's own translator: without params a string keeps its `{name}` places, which the module fills
const translate = createTranslator(catalogs)
const t: Tr = (key, p) => translate("ru", key, p)
const base = (id: string) => ({ id, label: id, evidence: [{ file: "a.ts", line: 1 }], confidence: "exact" as const })
const steps: any[] = [
  { ...base("m1"), kind: "middleware", name: "authenticate", role: "other" },
  { ...base("c1"), kind: "call", fn: "submitOrder", file: "s.ts", line: 3, steps: [
    { ...base("t1"), kind: "tx", steps: [
      { ...base("d1"), kind: "db", op: "select", tables: ["table:products"] },
      { ...base("g1"), kind: "branch", cond: "unavailable.length", then: [], exit: { status: 409, errorKind: "custom", code: "product_unavailable", message: "товар недоступен" } },
    ] },
  ] },
  { ...base("r1"), kind: "respond", statuses: [201, 200] },
]
const actors = [{ id: "client", kind: "client", label: "Клиент" }, { id: "api", kind: "api", label: "API" }, { id: "db", kind: "db", label: "БД" }]
const msg = (id: string, from: string, to: string, over: object = {}): any => ({ t: "msg", id, from, to, kind: "call", label: id, confidence: "exact", status: "ok", ...over })
const items: any[] = [
  msg("m1", "client", "api", { kind: "request", label: "POST /orders" }),
  { t: "frag", id: "f1", kind: "alt", cond: "товара нет", items: [msg("e1", "api", "client", { kind: "return", label: "409 товар недоступен", dashed: true })] },
  msg("m3", "api", "db", { kind: "db", note: "Проверяем наличие" }),
]

beforeAll(async () => { await loadNative() })
afterEach(() => { localStorage?.clear(); resetNativeStats(); vi.restoreAllMocks() })

describe("flow and swimlanes behind the switch", () => {
  it.each(["on", "shadow"])("%s: the same drawing as the TypeScript", (mode) => {
    localStorage.setItem("gora:native-core", mode)
    vi.spyOn(console, "debug").mockImplementation(() => {})
    for (const opts of [{}, { collapsed: new Set(["c1"]) }, { expanded: new Set(["c1"]) }]) expect(firstDifference(layoutFlow(steps, t, opts), flowLayout(steps, t, opts))).toBeNull()
    for (const width of [0, 420, 900]) expect(firstDifference(layoutSequence(actors, items, width), sequenceLayout(actors, items, width))).toBeNull()
    if (mode === "shadow") {
      expect(nativeStats().get("layoutFlow")).toMatchObject({ runs: 3, differs: 0, failures: 0 })
      expect(nativeStats().get("layoutSequence")).toMatchObject({ runs: 3, differs: 0, failures: 0 })
    }
  })
})
