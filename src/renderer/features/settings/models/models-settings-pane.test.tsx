import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it, vi } from "vitest"
import type { ModelCatalog } from "../../../../shared/model-config"

let catalog: ModelCatalog = { providers: [
  { id: "claude-code", label: "Claude Code", available: true, reason: null, purposes: ["hub", "tasks", "voice", "oneshot"], models: [] },
  { id: "kimi", label: "Kimi", available: true, reason: null, purposes: ["hub", "tasks", "voice", "oneshot"], models: [] },
  { id: "openai:lfm", label: "Мой сервер", available: true, reason: null, purposes: ["hub", "voice", "oneshot"], kind: "local", defaultModel: "lfm2-8b",
    models: [{ id: "lfm2-8b", name: "lfm2-8b", blurb: "Локальная модель на вашем сервере", variants: {} }] },
] }
const local = { provider: "openai:lfm", model: null, effort: "normal" as const }
vi.mock("./use-models-config", () => ({
  useModelsConfig: () => ({
    config: { default: local, purposes: {}, revision: 2, updatedAt: 0 },
    effective: {
      hub: { choice: local, source: "default", usable: true, reason: null, fallback: null },
      voice: { choice: local, source: "default", usable: true, reason: null, fallback: null },
      tasks: { choice: local, source: "default", usable: false, reason: "Локальная модель не работает с файлами и командами проекта", fallback: "модель чата проекта (если её нет — Claude Code)" },
      oneshot: { choice: local, source: "default", usable: true, reason: null, fallback: null },
    },
    get catalog() { return catalog }, catalogQuery: { isLoading: false, error: null, refetch: vi.fn() }, isLoading: false, save: vi.fn(), saving: false,
  }),
}))
vi.mock("../../../lib/atoms", async () => { const { atom } = await import("jotai"); return { agentsSettingsDialogActiveTabAtom: atom("models") } })
vi.mock("../subagent-defaults", () => ({ SubagentDefaults: () => <div>SUBAGENTS</div> }))
vi.mock("../routing-policy", () => ({ SubagentRouting: () => <div>ROUTING</div> }))
vi.mock("../../../lib/runtime-target", () => ({ getProfileKey: () => "p", useRuntimeTarget: () => ({ profileKey: "p" }) }))

const { ModelsSettingsPane } = await import("./models-settings-pane")

it("a local default: one name, no service line; project tasks say what runs instead", () => {
  const html = renderToStaticMarkup(<ModelsSettingsPane open />)
  // «Мой сервер» is the one name of the local model: no second select with the raw id.
  expect(html).toContain("Мой сервер")
  expect(html).not.toContain("lfm2-8b")
  expect(html).not.toContain("Локальная модель на вашем сервере")
  expect(html).toContain("Будет использовано: модель чата проекта (если её нет — Claude Code)")
  expect(html).toContain("Как по умолчанию — Мой сервер")
  expect(html).toContain("Если модель не ответит, ответит Claude")
  expect(html).not.toMatch(/только на Claude|Только для чатов/)
  // A local model has no effort levels.
  expect(html).not.toContain("Глубина")
})

it("the default comes first; the models of particular jobs are a collapsed list of exceptions", () => {
  const closed = renderToStaticMarkup(<ModelsSettingsPane />)
  expect(closed).toContain("По умолчанию")
  expect(closed).toContain("Другая модель для отдельных дел")
  expect(closed).toContain('aria-expanded="false"')
  expect(closed).not.toContain("Ассистент")
  expect(closed).not.toContain("Для одного чата")
  // The rules for helpers are not hidden behind the exceptions.
  expect(closed).toContain('data-settings-section="helpers"')
  expect(closed).toContain("ROUTING")
  const open = renderToStaticMarkup(<ModelsSettingsPane open />)
  expect(open).toContain("Ассистент")
  expect(open).toContain("Голосовой режим")
})

it("does not list unconnected providers: that is the job of «Провайдеры»", () => {
  const saved = catalog
  const off = (id: string, reasonCode: NonNullable<ModelCatalog["providers"][number]["reasonCode"]>, reason: string) =>
    ({ id, label: id, available: false, reason, reasonCode, purposes: ["hub" as const], models: [] })
  catalog = { providers: [...saved.providers,
    off("codex", "not-connected", "Not connected — connect it in “Connections”"),
    off("kimi", "not-responding", "Not responding — couldn't get the model list, reconnect"),
    off("cursor", "unavailable", "Unavailable right now"),
  ] }
  try {
    const html = renderToStaticMarkup(<ModelsSettingsPane />)
    expect(html).not.toContain("Не подключены")
    expect(html).not.toContain("Не отвечают")
    expect(html).not.toContain("Сейчас недоступны")
  } finally { catalog = saved }
})
