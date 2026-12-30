import { describe, expect, it } from "vitest"
import { AGENT_TOOLSETS, AGENT_TOOLSET_IDS, DEFAULT_AGENT_SPEND_GUARD, DEFAULT_AGENT_TOOLSET_POLICY, type AgentToolsetsOverview } from "../../../../shared/agent-toolsets"
import { createTranslator, catalogKeys, type Translate } from "../../../../shared/i18n"
import { catalogs } from "../../../../shared/i18n/catalogs"
import { SETTINGS_SECTIONS, SETTINGS_TABS, isCollectionPane, searchSettings, settingsTabForRoute, resolveSettingsRoute, settingsRouteId } from "../settings-model"
import { MONEY_MAX, TOOLSET_DEFAULTS, TOOLSET_ORDER, defaultOf, applyToolsetsPatch, orderedSets, parseUsd, pathName, policyPatch, capReached, unavailableKey, usdFieldText, whereSummary, worksNowhere } from "./agent-toolsets-model"

const translate = createTranslator(catalogs)
const t: Translate = (key, params) => translate("ru", key, params)
const overview = (): AgentToolsetsOverview => ({
  sets: AGENT_TOOLSET_IDS.map((id) => ({ id, spec: AGENT_TOOLSETS[id], policy: { ...DEFAULT_AGENT_TOOLSET_POLICY }, available: true, unavailableReason: null })),
  guard: { ...DEFAULT_AGENT_SPEND_GUARD }, defaults: { image: null, video: null, speech: null, music: null, sfx: null, transcribe: null }, agentMonthUsd: 0, agentMonthIncludesEstimates: false,
})

describe("agent toolsets tab model", () => {
  it("covers every set of the contract, in the tab's order", () => {
    expect([...TOOLSET_ORDER].sort()).toEqual([...AGENT_TOOLSET_IDS].sort())
    expect(orderedSets({ sets: [...overview().sets].reverse() }).map((set) => set.id)).toEqual([...TOOLSET_ORDER])
  })

  it("each Studio set names the default models it holds, and every field of the contract belongs to exactly one set", () => {
    expect(Object.keys(TOOLSET_DEFAULTS)).toEqual(["studio-image", "studio-video", "studio-audio", "studio-transcribe"])
    expect(TOOLSET_DEFAULTS["studio-audio"]!.map((item) => [item.field, item.audioKind])).toEqual([["speech", "speech"], ["music", "music"], ["sfx", "sfx"]])
    expect(TOOLSET_DEFAULTS["studio-transcribe"]).toEqual([{ field: "transcribe", kind: "transcript", audioKind: null }])
    const fields = Object.values(TOOLSET_DEFAULTS).flatMap((items) => items!.map((item) => item.field))
    expect([...fields].sort()).toEqual(["image", "music", "sfx", "speech", "transcribe", "video"])
    // every default has the label the tab prints
    for (const field of ["speech", "music", "sfx", "transcribe"]) expect(t(`settings.agentTools.model.fields.${field}`)).not.toContain("settings.")
  })

  it("a default saved before audio existed reads as not chosen", () => {
    expect(defaultOf({ image: "fal:x" }, "speech")).toBeNull()
    expect(defaultOf({ image: "fal:x" }, "image")).toBe("fal:x")
    expect(defaultOf({ speech: null }, "speech")).toBeNull()
  })

  it("a patch is applied the way the server will: one set's policy, the guard, the defaults", () => {
    const before = overview()
    const browser = before.sets.find((set) => set.id === "browser")!
    const after = applyToolsetsPatch(before, policyPatch(browser, { enabled: false }))
    expect(after.sets.find((set) => set.id === "browser")!.policy).toEqual({ ...DEFAULT_AGENT_TOOLSET_POLICY, enabled: false })
    expect(after.sets.filter((set) => set.id !== "browser").every((set) => set.policy.enabled)).toBe(true)
    expect(before.sets.find((set) => set.id === "browser")!.policy.enabled).toBe(true)
    expect(applyToolsetsPatch(before, { guard: { approveAboveUsd: 2, monthlyCapUsd: 5 } }).guard).toEqual({ approveAboveUsd: 2, monthlyCapUsd: 5 })
    expect(applyToolsetsPatch(before, { defaults: { image: "fal:x", video: null, speech: null, music: null, sfx: null, transcribe: null } }).defaults).toEqual({ image: "fal:x", video: null, speech: null, music: null, sfx: null, transcribe: null })
  })

  it("says where a set works in a few words", () => {
    const where = (id: "browser" | "blender", policy: Partial<typeof DEFAULT_AGENT_TOOLSET_POLICY>) => whereSummary({ spec: AGENT_TOOLSETS[id], policy: { ...DEFAULT_AGENT_TOOLSET_POLICY, ...policy } }, t)
    expect(where("browser", {})).toBe("Везде")
    expect(where("browser", { hub: false })).toBe("Все проекты")
    expect(where("browser", { projects: "selected" })).toBe("Только главный чат")
    expect(where("browser", { projects: "selected", projectPaths: ["/a", "/b"] })).toBe("Главный чат и проекты: 2")
    expect(where("browser", { hub: false, projects: "selected", projectPaths: ["/a"] })).toBe("Проекты: 1")
    expect(where("browser", { hub: false, projects: "selected" })).toBe("Нигде")
    // The main chat flag means nothing for a set that never runs there.
    expect(where("blender", { hub: true })).toBe("Все проекты")
    expect(where("blender", { hub: true, projects: "selected" })).toBe("Нигде")
    // A set that is off never says «Везде».
    expect(where("browser", { enabled: false })).toBe("Выключено")
    expect(where("browser", { enabled: false, hub: false, projects: "selected" })).toBe("Выключено")
    const nowhere = (id: "browser" | "blender", policy: Partial<typeof DEFAULT_AGENT_TOOLSET_POLICY>) => worksNowhere({ spec: AGENT_TOOLSETS[id], policy: { ...DEFAULT_AGENT_TOOLSET_POLICY, ...policy } })
    expect([nowhere("browser", {}), nowhere("browser", { hub: false, projects: "selected" }), nowhere("blender", { projects: "selected" }), nowhere("browser", { enabled: false, hub: false, projects: "selected" })]).toEqual([false, true, true, false])
  })

  it("reads a typed sum and refuses what is not one", () => {
    expect(parseUsd("0.5", 1000)).toBe(0.5)
    expect(parseUsd(" $2 ", 1000)).toBe(2)
    expect(parseUsd("1,25", 1000)).toBe(1.25)
    expect(parseUsd("0", 1000)).toBe(0)
    expect(parseUsd("1000", 1000)).toBe(1000)
    for (const wrong of ["", "-1", "1000.01", "abc", "1.234", "1e3", "1.", ".5", "1 000,5,5"]) expect(parseUsd(wrong, 1000)).toBeNull()
    expect(MONEY_MAX).toEqual({ approveAboveUsd: 1000, monthlyCapUsd: 100_000 })
    expect([usdFieldText(0.5), usdFieldText(20), usdFieldText(1.25), usdFieldText(0)]).toEqual(["0.50", "20", "1.25", "0"])
    // A cap of 0 means «не тратят совсем», not a used-up month.
    expect([capReached(3, 20), capReached(20, 20), capReached(21.5, 20), capReached(0, 0), capReached(5, 0)]).toEqual([false, true, true, false, false])
  })

  it("names an unavailable reason, an unknown one included, and a path by its last part", () => {
    expect(["no-provider", "no-ffmpeg", "not-installed", "new", null].map((reason) => unavailableKey(reason)).map((key) => key.split(".").pop())).toEqual(["noProvider", "noFfmpeg", "notInstalled", "unknown", "unknown"])
    expect(["blender", "browser", "decisions"].map((id) => unavailableKey("not-installed", id).split(".").pop())).toEqual(["notInstalled", "notInstalledBrowser", "notInstalledDecisions"])
    expect([pathName("/srv/sites/catalog"), pathName("/srv/sites/blog/"), pathName("C:\\work\\shop")]).toEqual(["catalog", "blog", "shop"])
  })

  it("every set and every reason has its words in both languages", () => {
    for (const locale of ["ru", "en"] as const) {
      const keys = new Set(catalogKeys(catalogs[locale]))
      for (const key of ["studioImage", "studioVideo", "mediaProcess", "blender", "browser", "decisions"]) {
        expect(keys.has(`settings.agentTools.sets.${key}.name`)).toBe(true)
        expect(keys.has(`settings.agentTools.sets.${key}.text`)).toBe(true)
      }
      for (const reason of ["no-provider", "no-ffmpeg", "not-installed", null]) expect(keys.has(unavailableKey(reason))).toBe(true)
    }
    const agentKeys = (locale: "ru" | "en") => catalogKeys(catalogs[locale]).filter((key) => /^(settings\.agentTools|studio\.(request|source))\./.test(key)).sort()
    expect(agentKeys("en")).toEqual(agentKeys("ru"))
    expect(agentKeys("ru").length).toBeGreaterThan(50)
  })

  it("the tab sits beside the plugins tab (which holds the MCP servers) as a form page and settings search finds it", () => {
    const page = SETTINGS_SECTIONS.find((section) => section.id === "tools:extensions")!
    expect(SETTINGS_TABS["tools:extensions"]!.map((tab) => tab.id)).toEqual(["skills", "agents", "plugins", "agent-tools"])
    expect(SETTINGS_TABS["tools:extensions"]!.find((tab) => tab.id === "agent-tools")!.label).toBe("Инструменты агентов")
    expect(settingsTabForRoute("tools:extensions", "agent-tools")).toBe("agent-tools")
    expect(settingsRouteId(resolveSettingsRoute("tools:extensions#agent-spend"))).toBe("ai:providers#agent-spend")
    expect(isCollectionPane(page, "agent-tools")).toBe(false)
    expect(isCollectionPane(page, "mcp")).toBe(true)
    expect(isCollectionPane(page)).toBe(true)
    for (const query of ["генерация видео", "blender", "ffmpeg", "инструменты агентов"]) {
      expect(searchSettings(query).map((result) => result.id)).toContain("tools:extensions#agent-tools")
    }
    for (const query of ["расходы агентов", "лимит", "budget", "ограничить расходы"]) {
      expect(searchSettings(query).map((result) => result.id)).toContain("ai:providers#agent-spend")
    }
  })
})
