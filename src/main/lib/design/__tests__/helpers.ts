import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach } from "vitest"
import { serializeDesignFile, type DesignFileKind } from "../../../../shared/design"
import { memoryKv } from "../../structure/__tests__/memory-kv"
import type { DesignToolDeps } from "../tool-run"

const dirs: string[] = []
export function tempRoot(): string {
  const d = mkdtempSync(join(tmpdir(), "design-"))
  dirs.push(d)
  return d
}
export function cleanupRoots(): void {
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
}

const color = (key: string, light: string, dark: string, role?: string) => ({ key, type: "color", ...(role ? { role } : {}), themes: { light, dark } })
export const brandFixture = () => ({
  key: "brand", essence: "Calm tool", tone: "Plain, short", prohibitions: ["no gradients"],
  tokens: [color("token:color.accent", "#0034ff", "#4d79ff", "accent"), color("token:color.bg", "#ffffff", "#0b0b0c", "background"), { key: "token:space.4", type: "spacing", value: "16px" }],
  typeScale: [{ id: "body", size: 14, lineHeight: 1.5, weight: 400 }], spacing: { unit: 4, scale: [4, 8, 16] }, radii: [{ id: "md", px: 8 }], rules: [],
})
/**
 * The identity of a synthetic fixture brand: palette in both themes, fonts, mood and rules. Deliberately artificial (a test pattern, every name says
 * FIXTURE) so no test can pass off a real-looking brand; the teal hue is not one a generated interface defaults to.
 */
export const identityFixture = (accent = "oklch(0.55 0.1 190)") => ({
  summary: "FIXTURE: a plain widget catalogue tool, not a real brand.",
  palette: { bg: "oklch(0.99 0.004 190)", surface: "oklch(0.97 0.006 190)", fg: "oklch(0.2 0.02 190)", muted: "oklch(0.5 0.02 190)", border: "oklch(0.9 0.01 190)", accent },
  paletteDark: { bg: "oklch(0.18 0.01 190)", surface: "oklch(0.23 0.012 190)", fg: "oklch(0.95 0.01 190)", muted: "oklch(0.72 0.02 190)", border: "oklch(0.32 0.012 190)", accent: "oklch(0.72 0.1 190)" },
  fonts: { display: "Fixture Display", body: "Fixture Text", mono: "Fixture Mono" },
  mood: "FIXTURE test pattern",
  references: ["fixture reference one"],
  directionRules: ["FIXTURE rule: one accent colour, at most twice per screen", "FIXTURE rule: body text on a 4px grid", "FIXTURE rule: corners are 8px"],
})
/** A rationale that passes every brand rule: FIXTURE text, a detail "only this project has", sources, basedOn. */
export const rationaleFixture = () => ({
  why: "FIXTURE ONLY, not a real brand: the single teal accent over tinted neutrals follows from this widget catalogue tool, which is read all day.",
  projectDetail: "FIXTURE ONLY: the catalogue lists exactly seventeen widgets and the brand marks the seventeenth.",
  sources: ["fixtures/catalogue.md"],
  basedOn: "new" as const,
})
/**
 * A brand that is complete and passes every brand rule: the bare brand's tokens (accent changed to a teal, so the token is not a default
 * indigo) plus the identity and the rationale. `brandFixture()` stays the bare brand of the earlier format.
 */
export const completeBrandFixture = () => {
  const bare = brandFixture()
  return {
    ...bare, ...identityFixture(), rationale: rationaleFixture(),
    tokens: bare.tokens.map((t) => (t.key === "token:color.accent" ? color("token:color.accent", "#00897b", "#26a69a", "accent") : t)),
    rules: [{ id: "one-accent", text: "One accent colour, at most twice per screen" }],
  }
}
/** A brand kept in the history: the complete brand under a history key with the time it was replaced. */
export const historyFixture = (slug = "20261201-100000", archivedAt = 1_000_000) => ({ ...completeBrandFixture(), key: `brand-option:${slug}`, archivedAt })

export const componentFixture = (slug = "button") => ({ key: `component:${slug}`, purpose: "Primary action", uses: ["token:color.accent"], states: [{ id: "default" }, { id: "focus" }, { id: "disabled" }] })
export const screenFixture = (slug = "orders.list", extra: Record<string, unknown> = {}) => ({
  key: `screen:web/${slug}`, route: "/orders", purpose: "See today's orders",
  regions: [{ id: "list", uses: ["component:button"] }],
  states: [{ id: "ready" }, { id: "loading" }, { id: "empty", note: "No orders yet: a hint and a Create order button" }, { id: "error", note: "Orders could not be loaded because the server did not answer; offer Retry. The typed filter is kept." }, { id: "edge", notNeeded: "the list is paged, a long list never grows the page" }],
  data: [{ id: "orders", reads: "endpoint:GET /api/orders" }],
  actions: [{ id: "cancel", kind: "mutate", calls: "endpoint:POST /api/orders/:id/cancel", onSuccess: "refresh", onError: "message" }, { id: "sort", kind: "local", localReason: "rows already loaded" }],
  ...extra,
})
export const journeyFixture = () => ({ key: "journey:cancel", purpose: "Cancel an order", steps: [{ ref: "screen:web/orders.list" }], successEnd: "screen:web/orders.list" })

export function canon(kind: DesignFileKind, value: unknown): string {
  const r = serializeDesignFile(kind, value)
  if (!r.ok) throw new Error(JSON.stringify(r.issues))
  return r.text
}

export const CHAT = "chat-1"
export const toolDeps = (root: string, over: Partial<DesignToolDeps> & { projectPath?: string } = {}): DesignToolDeps => {
  const { projectPath, ...rest } = over
  return {
    sqlite: memoryKv(), enabled: true, now: () => 1_000_000,
    resolveRoot: () => ({ projectId: "p1", root, projectPath: projectPath ?? "/project-main" }),
    endpoints: (_p, ref) => ({ exact: /GET \/api\/orders$/.test(ref) ? "endpoint:GET /api/orders" : null, candidates: ["endpoint:GET /api/orders", "endpoint:POST /api/orders"] }),
    // plan and UI kit gates have tests of their own (canvas-gates.test.ts)
    ...({ gates: false } as object),
    ...rest,
  }
}
