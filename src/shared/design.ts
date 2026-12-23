/**
 * The data contract of the design layer of the «Схема» (Blueprint) section: brand, components, screens, journeys, the
 * `design.json` manifest, approvals and claims. Pure (zod only, no node/electron): used by the server, the tool and the
 * renderer. The prose contract is docs/design-contract.md; keep both in step.
 *
 * Source of truth is the files under `.gora/design/` in the project's repository (one file per entity). Links between
 * entities are never stored: `deriveLinks` computes them from the references inside screens, components and journeys.
 */
import { z } from "zod"
import { endpointKey } from "./structure"

// ---- limits ----
export const DESIGN_DIR = ".gora/design"
export const DESIGN_VERSION = 1
export const DESIGN_LIMITS = {
  screens: 400, components: 300, tokens: 600, journeys: 100,
  /** Replaced brands kept as history in `brand.options/`; the oldest is pushed out by the next one. */
  brandHistory: 5,
  /** One file, in UTF-8 bytes. */
  fileBytes: 64 * 1024,
  regions: 30, states: 16, data: 30, actions: 60, steps: 60, uses: 40, variants: 20, prohibitions: 20, rules: 40, typeScale: 16, radii: 12,
  apps: 8, overrides: 8, slug: 48, dotted: 96, text: 240, long: 400,
  claimTtlMs: 6 * 3_600_000,
} as const

// ---- keys ----
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const DOTTED_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.[a-z0-9]+(?:-[a-z0-9]+)*)*$/
const PROCESS_RE = /^process:([A-Za-z0-9][A-Za-z0-9._-]{0,59})$/
const ENDPOINT_RE = /^endpoint:(?:([a-z0-9][a-z0-9-]*)\/)?(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS) (\/\S*)$/

export const isSlug = (s: string): boolean => s.length <= DESIGN_LIMITS.slug && SLUG_RE.test(s)
export const isDotted = (s: string): boolean => s.length <= DESIGN_LIMITS.dotted && DOTTED_RE.test(s)

export const tokenKey = (path: string) => `token:${path}`
export const componentKey = (slug: string) => `component:${slug}`
export const screenKey = (app: string, slug: string) => `screen:${app}/${slug}`
export const actionKey = (screen: string, action: string) => `${screen}@${action}`
export const journeyKey = (slug: string) => `journey:${slug}`

export type DesignKeyKind = "token" | "component" | "screen" | "action" | "journey" | "endpoint" | "process"
export type DesignKeyParts =
  | { kind: "token"; key: string; path: string; group: string }
  | { kind: "component"; key: string; slug: string }
  | { kind: "screen"; key: string; app: string; slug: string }
  | { kind: "action"; key: string; app: string; slug: string; action: string; screen: string }
  | { kind: "journey"; key: string; slug: string }
  | { kind: "endpoint"; key: string; unit: string | null; method: string; path: string }
  | { kind: "process"; key: string; id: string }

/**
 * An endpoint reference in any of the forms an agent writes ("endpoint:POST /api/orders/:id/cancel", with or without a unit)
 * as the canonical key the structure layer uses ("endpoint:POST /api/orders/{}/cancel"). null when it is not an endpoint ref.
 */
export function canonicalEndpointRef(ref: string): string | null {
  const m = ENDPOINT_RE.exec(ref.trim().replace(/\s+/g, " "))
  if (!m) return null
  return endpointKey(m[2]!, m[3]!, m[1] ?? null)
}

/** Split a key into its parts; null when it is not a valid design key. Endpoint keys come back canonical. */
export function parseDesignKey(raw: string): DesignKeyParts | null {
  const key = raw.trim()
  const colon = key.indexOf(":")
  if (colon < 0) return null
  const head = key.slice(0, colon), rest = key.slice(colon + 1)
  switch (head) {
    case "token": {
      if (!isDotted(rest) || !rest.includes(".")) return null
      return { kind: "token", key, path: rest, group: rest.split(".")[0]! }
    }
    case "component":
      return isSlug(rest) ? { kind: "component", key, slug: rest } : null
    case "journey":
      return isSlug(rest) ? { kind: "journey", key, slug: rest } : null
    case "screen": {
      const at = rest.indexOf("@")
      const screenPart = at < 0 ? rest : rest.slice(0, at)
      const slash = screenPart.indexOf("/")
      if (slash < 1) return null
      const app = screenPart.slice(0, slash), slug = screenPart.slice(slash + 1)
      if (!isSlug(app) || !isDotted(slug)) return null
      if (at < 0) return { kind: "screen", key, app, slug }
      const action = rest.slice(at + 1)
      if (!isSlug(action)) return null
      return { kind: "action", key, app, slug, action, screen: `screen:${screenPart}` }
    }
    case "endpoint": {
      const canon = canonicalEndpointRef(key)
      if (!canon) return null
      const m = ENDPOINT_RE.exec(canon)
      if (!m) return null
      return { kind: "endpoint", key: canon, unit: m[1] ?? null, method: m[2]!, path: m[3]! }
    }
    case "process": {
      const m = PROCESS_RE.exec(key)
      return m ? { kind: "process", key, id: m[1]! } : null
    }
    default:
      return null
  }
}

/** The screen key of a screen or action key; null for other keys. */
export function screenOfKey(key: string): string | null {
  const p = parseDesignKey(key)
  return p?.kind === "screen" ? p.key : p?.kind === "action" ? p.screen : null
}

const keyRef = (kinds: readonly DesignKeyKind[], what: string) =>
  z.string().trim().max(400).refine((s) => {
    const p = parseDesignKey(s)
    return !!p && kinds.includes(p.kind)
  }, { message: `expected ${what}` })

export const tokenRefSchema = keyRef(["token"], "a token key like token:color.accent")
export const componentRefSchema = keyRef(["component"], "a component key like component:button")
export const screenRefSchema = keyRef(["screen"], "a screen key like screen:web/orders.list")
export const actionRefSchema = keyRef(["action"], "an action key like screen:web/orders.list@cancel")
export const journeyRefSchema = keyRef(["journey"], "a journey key like journey:checkout")
export const endpointRefSchema = keyRef(["endpoint"], "an endpoint key like endpoint:GET /api/orders")
export const processRefSchema = keyRef(["process"], "a process key like process:cancel-order")
export const usesRefSchema = keyRef(["token", "component"], "a token: or component: key")
export const stepRefSchema = keyRef(["screen", "action"], "a screen: or screen:...@action key")

// ---- shared pieces ----
const str = (max: number) => z.string().trim().min(1).max(max)
const text = (max: number) => z.string().trim().max(max)
const slugStr = z.string().trim().min(1).max(DESIGN_LIMITS.slug).regex(SLUG_RE, "lowercase letters, digits and hyphens")
const uniqueIds = (items: readonly { id: string }[], ctx: z.RefinementCtx, what: string) => {
  const seen = new Set<string>()
  items.forEach((it, i) => {
    if (seen.has(it.id)) ctx.addIssue({ code: "custom", message: `duplicate ${what} id "${it.id}"`, path: [i, "id"] })
    seen.add(it.id)
  })
}

/** A state of a screen or a component. `notNeeded` is the explicit "this state does not apply", with the reason. */
export const stateSchema = z.object({ id: slugStr, note: text(DESIGN_LIMITS.text).optional(), notNeeded: text(DESIGN_LIMITS.text).optional(), by: z.literal("canvas").optional() }).strict()
export type DesignState = z.infer<typeof stateSchema>
/**
 * The five states of a screen. `ready` is the populated state (the id the contract has always used; "populated" is its name in the
 * state-coverage rule), `edge` is the extreme case (one huge or tiny value, a very long text, the maximum list). An error state says
 * what happened, why and what to do, keeps the user's input, and is never shown as "empty".
 */
export const SCREEN_STATES = ["ready", "loading", "empty", "error", "edge"] as const
export type ScreenStateId = (typeof SCREEN_STATES)[number]
/** The required screen states that are neither described nor explicitly marked "not needed" with a reason. */
export const missingScreenStates = (states: readonly DesignState[]): ScreenStateId[] => SCREEN_STATES.filter((id) => !stateCovered(states, id))
export const COMPONENT_STATES = ["default", "hover", "active", "focus", "disabled", "loading", "error", "selected"] as const
/** A state counts as handled when it is described, or explicitly marked as not needed with a reason. */
export const stateCovered = (states: readonly DesignState[], id: string): boolean => states.some((s) => s.id === id && (s.notNeeded === undefined || s.notNeeded.length > 0))

export const sourceSchema = z.object({ file: str(500) }).strict()
export type DesignSource = z.infer<typeof sourceSchema>

// ---- brand ----
export const TOKEN_TYPES = ["color", "font", "size", "spacing", "radius", "shadow", "duration", "other"] as const
export type TokenType = (typeof TOKEN_TYPES)[number]
export const COLOR_ROLES = ["background", "surface", "text", "text-muted", "accent", "accent-text", "border", "success", "warning", "danger", "info"] as const
export type ColorRole = (typeof COLOR_ROLES)[number]
export const THEMES = ["light", "dark"] as const
/**
 * Where a token sits (adapted from the token layering of Open Design, Apache-2.0, see THIRD_PARTY_NOTICES.md):
 * identity = the brand's own value, no fallback; structure = scales and grid (type sizes, spacing); default = must exist, has a
 * fallback in shared defaults; slot = an alias of a neighbouring token (`alias`), holds no value of its own.
 */
export const TOKEN_LAYERS = ["identity", "structure", "default", "slot"] as const
export type TokenLayer = (typeof TOKEN_LAYERS)[number]
export const RULE_CHECKS = ["raw-color", "raw-size", "raw-spacing", "raw-radius"] as const
const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
export const isHexColor = (s: string): boolean => HEX_RE.test(s)
const hexSchema = z.string().trim().regex(HEX_RE, "a hex colour: #rgb, #rrggbb or #rrggbbaa")

/** A colour token has a hex value per theme and (usually) a role; every other token has one value. */
export const tokenSchema = z.object({
  key: tokenRefSchema,
  type: z.enum(TOKEN_TYPES),
  role: z.enum(COLOR_ROLES).optional(),
  layer: z.enum(TOKEN_LAYERS).optional(),
  /** Only on a `slot` token: the token it stands for. It must exist (the `links.dangling` check) and have the same type. */
  alias: tokenRefSchema.optional(),
  value: str(200).optional(),
  themes: z.object({ light: hexSchema, dark: hexSchema }).strict().optional(),
  note: text(DESIGN_LIMITS.text).optional(),
}).strict().superRefine((t, ctx) => {
  if (t.alias !== undefined) {
    if (t.layer !== "slot") ctx.addIssue({ code: "custom", message: "only a slot token has an alias (set layer to slot)", path: ["alias"] })
    if (t.alias === t.key) ctx.addIssue({ code: "custom", message: "a token cannot alias itself", path: ["alias"] })
    if (t.value !== undefined) ctx.addIssue({ code: "custom", message: "an alias token takes its value from the target, not value", path: ["value"] })
    if (t.themes) ctx.addIssue({ code: "custom", message: "an alias token takes its themes from the target", path: ["themes"] })
    return
  }
  if (t.layer === "slot") ctx.addIssue({ code: "custom", message: "a slot token needs an alias", path: ["alias"] })
  if (t.type === "color") {
    if (!t.themes) ctx.addIssue({ code: "custom", message: "a colour token needs themes {light, dark}", path: ["themes"] })
    if (t.value !== undefined) ctx.addIssue({ code: "custom", message: "a colour token has themes, not value", path: ["value"] })
  } else {
    if (t.value === undefined) ctx.addIssue({ code: "custom", message: `a ${t.type} token needs a value`, path: ["value"] })
    if (t.themes) ctx.addIssue({ code: "custom", message: "only colour tokens have themes", path: ["themes"] })
    if (t.role) ctx.addIssue({ code: "custom", message: "only colour tokens have a role", path: ["role"] })
  }
})
export type DesignToken = z.infer<typeof tokenSchema>

export const typeStepSchema = z.object({
  id: slugStr,
  /** px */
  size: z.number().min(8).max(160),
  /** unitless ratio */
  lineHeight: z.number().min(0.8).max(3),
  weight: z.number().int().min(100).max(900),
  family: z.enum(["sans", "serif", "mono", "display"]).optional(),
  use: text(120).optional(),
}).strict()
export const spacingSchema = z.object({ unit: z.number().min(1).max(32), scale: z.array(z.number().min(0).max(512)).min(1).max(24) }).strict()
export const radiusSchema = z.object({ id: slugStr, px: z.number().min(0).max(999) }).strict()
export const ruleSchema = z.object({ id: slugStr, text: str(DESIGN_LIMITS.text), check: z.enum(RULE_CHECKS).optional() }).strict()

// ---- the brand's identity: palette, fonts, mood, rules and the rationale (adapted from the direction format of Open Design, Apache-2.0) ----
/** `oklch(L C H)` or `oklch(L C H / A)`: L 0-1 or 0%-100%, C 0-0.5, H 0-360 (optionally `deg`), A 0-1 or 0%-100%. */
const OKLCH_RE = /^oklch\(\s*(\d*\.?\d+%?)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:deg)?\s*(?:\/\s*(\d*\.?\d+%?)\s*)?\)$/i
const unit = (raw: string): number => (raw.endsWith("%") ? Number(raw.slice(0, -1)) / 100 : Number(raw))
/** The numbers of an OKLch colour string (lightness 0-1, chroma, hue in degrees, alpha 0-1); null when it is not one. */
export function parseOklch(raw: string): { l: number; c: number; h: number; alpha: number } | null {
  const m = OKLCH_RE.exec(raw.trim())
  if (!m) return null
  const l = unit(m[1]!), c = Number(m[2]), h = Number(m[3]), alpha = m[4] === undefined ? 1 : unit(m[4])
  if (![l, c, h, alpha].every(Number.isFinite) || l < 0 || l > 1 || c < 0 || c > 0.5 || h < 0 || h > 360 || alpha < 0 || alpha > 1) return null
  return { l, c, h, alpha }
}
const oklchSchema = z.string().trim().refine((s) => parseOklch(s) !== null, { message: "an OKLch colour such as oklch(0.62 0.19 264): lightness 0-1, chroma 0-0.5, hue 0-360" })
/** The six meaning colours of a brand. */
export const PALETTE_KEYS = ["bg", "surface", "fg", "muted", "border", "accent"] as const
export const paletteSchema = z.object({ bg: oklchSchema, surface: oklchSchema, fg: oklchSchema, muted: oklchSchema, border: oklchSchema, accent: oklchSchema }).strict()
export type DesignPalette = z.infer<typeof paletteSchema>
export const fontsSchema = z.object({ display: str(80), body: str(80), mono: str(80).optional() }).strict()
/** What a brand is based on: made new for the project, taken from the code that is there (`extract`), or from a reference the owner gave. */
export const BRAND_BASED_ON = ["new", "extracted", "owner-reference"] as const
export type BrandBasedOn = (typeof BRAND_BASED_ON)[number]
/**
 * Why this brand and not another: `why` (what in THIS product leads to these decisions), `projectDetail` (at least one detail only this
 * project has), `sources` (what was studied: file paths, documents, links the owner gave), `basedOn`. Every field is optional in the file so
 * an older or partial brand still reads; the checks `brand.rationale` and `brand.rationale-quality` say what is missing.
 */
export const rationaleSchema = z.object({
  why: text(DESIGN_LIMITS.long).optional(),
  projectDetail: text(DESIGN_LIMITS.long).optional(),
  sources: z.array(str(300)).max(20).optional(),
  basedOn: z.enum(BRAND_BASED_ON).optional(),
}).strict()
export type DesignRationale = z.infer<typeof rationaleSchema>

const directionFields = {
  /** One sentence for the approval card. */
  summary: str(200),
  /** The six colours in OKLch for the light theme; `paletteDark` the same for the dark one. */
  palette: paletteSchema,
  paletteDark: paletteSchema.optional(),
  fonts: fontsSchema,
  mood: str(120),
  references: z.array(str(200)).max(6).optional(),
  /** Three to five rules a reviewer can observe on a finished screen ("one accent, at most twice per screen"). */
  directionRules: z.array(str(200)).min(3).max(5),
}

const brandFields = {
  essence: text(DESIGN_LIMITS.long),
  tone: text(DESIGN_LIMITS.long),
  /** "We do not do this". */
  prohibitions: z.array(str(200)).max(DESIGN_LIMITS.prohibitions),
  tokens: z.array(tokenSchema).max(DESIGN_LIMITS.tokens),
  typeScale: z.array(typeStepSchema).max(DESIGN_LIMITS.typeScale),
  spacing: spacingSchema.optional(),
  radii: z.array(radiusSchema).max(DESIGN_LIMITS.radii),
  rules: z.array(ruleSchema).max(DESIGN_LIMITS.rules),
  /** The identity of the brand (summary, palette, fonts, mood, references, rules). Optional in the file (a brand taken from code may not have it yet); the check `brand.complete` blocks without it. */
  ...Object.fromEntries(Object.entries(directionFields).map(([k, v]) => [k, v.optional()])) as { [K in keyof typeof directionFields]: z.ZodOptional<(typeof directionFields)[K]> },
  /** Why this brand: see `rationaleSchema`. Absent in a brand written before the rationale existed: it reads as proposed, with a warning. */
  rationale: rationaleSchema.optional(),
  /** Optional per-app token overrides on top of the one project brand (web, mobile). */
  overrides: z.array(z.object({ app: slugStr, tokens: z.array(tokenSchema).max(100) }).strict()).max(DESIGN_LIMITS.overrides).optional(),
}
/**
 * Alias chains inside one set of tokens: no cycle, and an alias points at a token of the same type. A target that does not exist is not
 * judged here (it is a dangling link, found by `findDanglingLinks`). Only the tokens `own` lists are reported, at the path `pathOf` gives.
 */
function aliasIssues(tokens: readonly DesignToken[], own: readonly DesignToken[], ctx: z.RefinementCtx, pathOf: (index: number) => (string | number)[]) {
  const byKey = new Map(tokens.map((t) => [t.key, t]))
  own.forEach((t, i) => {
    if (!t.alias) return
    const path = [...pathOf(i), "alias"]
    const target = byKey.get(t.alias)
    if (target && target.type !== t.type) ctx.addIssue({ code: "custom", message: `${t.key} (${t.type}) aliases ${t.alias}, a ${target.type} token`, path })
    const seen = new Set([t.key])
    for (let cur = target; cur?.alias; cur = byKey.get(cur.alias)) {
      if (seen.has(cur.alias)) { ctx.addIssue({ code: "custom", message: `alias cycle through ${t.key}`, path }); break }
      seen.add(cur.key)
    }
  })
}
const brandChecks = (b: { tokens: DesignToken[]; typeScale: { id: string }[]; radii: { id: string }[]; rules: { id: string }[]; overrides?: { tokens: DesignToken[] }[] }, ctx: z.RefinementCtx) => {
  const seen = new Set<string>()
  b.tokens.forEach((t, i) => {
    if (seen.has(t.key)) ctx.addIssue({ code: "custom", message: `duplicate token ${t.key}`, path: ["tokens", i, "key"] })
    seen.add(t.key)
  })
  aliasIssues(b.tokens, b.tokens, ctx, (i) => ["tokens", i])
  ;(b.overrides ?? []).forEach((o, oi) =>
    aliasIssues([...b.tokens.filter((t) => !o.tokens.some((x) => x.key === t.key)), ...o.tokens], o.tokens, ctx, (i) => ["overrides", oi, "tokens", i]))
  uniqueIds(b.typeScale, ctx, "type step")
  uniqueIds(b.radii, ctx, "radius")
  uniqueIds(b.rules, ctx, "rule")
  const total = b.tokens.length + (b.overrides ?? []).reduce((n, o) => n + o.tokens.length, 0)
  if (total > DESIGN_LIMITS.tokens) ctx.addIssue({ code: "custom", message: `at most ${DESIGN_LIMITS.tokens} tokens in total`, path: ["tokens"] })
}
export const brandSchema = z.object({ key: z.literal("brand"), ...brandFields }).strict().superRefine(brandChecks)
export type DesignBrand = z.infer<typeof brandSchema>
/**
 * One entry of the brand history (`brand.options/<slug>.json`): a brand that was replaced, kept as it was (`archivedAt`). Read only: nothing
 * restores it, and the last `DESIGN_LIMITS.brandHistory` are kept. A file written before the brand was a single one (title, a text
 * `rationale`, any subset of the identity) still reads.
 */
export const brandOptionSchema = z.object({
  key: z.string().regex(/^brand-option:[a-z0-9]+(?:-[a-z0-9]+)*$/),
  title: str(80).optional(),
  /** Milliseconds since the epoch when the brand was replaced; absent in a file of the earlier format (read as the oldest). */
  archivedAt: z.number().int().positive().optional(),
  ...brandFields,
  rationale: z.union([rationaleSchema, text(DESIGN_LIMITS.text)]).optional(),
}).strict().superRefine(brandChecks)
export type DesignBrandOption = z.infer<typeof brandOptionSchema>

// ---- components ----
export const componentSchema = z.object({
  key: componentRefSchema,
  name: text(80).optional(),
  purpose: text(DESIGN_LIMITS.text),
  /** Tokens and other components this one is built from. */
  uses: z.array(usesRefSchema).max(DESIGN_LIMITS.uses).optional(),
  variants: z.array(slugStr).max(DESIGN_LIMITS.variants).optional(),
  states: z.array(stateSchema).max(DESIGN_LIMITS.states),
  source: sourceSchema.optional(),
}).strict().superRefine((c, ctx) => {
  uniqueIds(c.states, ctx, "state")
  if (c.uses?.includes(c.key)) ctx.addIssue({ code: "custom", message: "a component cannot use itself", path: ["uses"] })
})
export type DesignComponent = z.infer<typeof componentSchema>

// ---- screens ----
export const ACTION_KINDS = ["navigate", "mutate", "local"] as const
export type ActionKind = (typeof ACTION_KINDS)[number]
export const regionSchema = z.object({ id: slugStr, label: text(80).optional(), uses: z.array(componentRefSchema).max(DESIGN_LIMITS.uses), note: text(DESIGN_LIMITS.text).optional() }).strict()
export const dataReadSchema = z.object({
  id: slugStr, reads: endpointRefSchema,
  /** The request is not in code or the server plan yet: it is stored as planned and checked at stage 3. */
  planned: z.boolean().optional(),
  /** Written by the canvas sync (links.ts projectScreen): rebuilt on each sync, dropped when the bind goes. */
  by: z.literal("canvas").optional(),
}).strict()
/**
 * One thing the user can do on a screen. navigate: `to` (a screen). mutate: `calls` (an endpoint), with the outcome of success and
 * error described. local: nothing leaves the screen, `localReason` says why no request is needed.
 */
export const actionSchema = z.object({
  id: slugStr, kind: z.enum(ACTION_KINDS), label: text(80).optional(),
  /** The block of the screen the action sits in (a region id): where its pin goes on the sketch and on the screenshot. Optional; absent in files written before it existed. */
  region: slugStr.optional(),
  to: screenRefSchema.optional(),
  calls: endpointRefSchema.optional(), planned: z.boolean().optional(),
  /** Written from the canvas (design-canvas/links.ts): how the transition goes, the canvas node it comes from and its trigger. */
  mode: z.enum(["push", "replace", "overlay"]).optional(), el: text(120).optional(), trigger: text(40).optional(),
  localReason: text(DESIGN_LIMITS.text).optional(),
  onSuccess: text(DESIGN_LIMITS.text).optional(), onError: text(DESIGN_LIMITS.text).optional(),
}).strict().superRefine((a, ctx) => {
  const need = (field: "to" | "calls" | "localReason", value: unknown) => {
    if (value === undefined || value === "") ctx.addIssue({ code: "custom", message: `a ${a.kind} action needs ${field}`, path: [field] })
  }
  const forbid = (field: "to" | "calls" | "localReason" | "onSuccess" | "onError" | "planned" | "mode") => {
    if (a[field] !== undefined) ctx.addIssue({ code: "custom", message: `a ${a.kind} action has no ${field}`, path: [field] })
  }
  if (a.kind === "navigate") { need("to", a.to); forbid("calls"); forbid("localReason"); forbid("onSuccess"); forbid("onError"); forbid("planned") }
  if (a.kind === "mutate") { need("calls", a.calls); forbid("to"); forbid("localReason"); forbid("mode") }
  if (a.kind === "local") { need("localReason", a.localReason); forbid("to"); forbid("calls"); forbid("onSuccess"); forbid("onError"); forbid("planned"); forbid("mode") }
})
export type ScreenAction = z.infer<typeof actionSchema>
export const screenSchema = z.object({
  key: screenRefSchema,
  name: text(80).optional(),
  route: str(200).refine((r) => r.startsWith("/"), { message: "a route starts with /" }),
  purpose: text(DESIGN_LIMITS.text),
  regions: z.array(regionSchema).max(DESIGN_LIMITS.regions),
  states: z.array(stateSchema).max(DESIGN_LIMITS.states),
  data: z.array(dataReadSchema).max(DESIGN_LIMITS.data),
  actions: z.array(actionSchema).max(DESIGN_LIMITS.actions),
  source: sourceSchema.optional(),
}).strict().superRefine((s, ctx) => {
  uniqueIds(s.regions, ctx, "region")
  uniqueIds(s.states, ctx, "state")
  uniqueIds(s.data, ctx, "data")
  uniqueIds(s.actions, ctx, "action")
  s.actions.forEach((a, i) => {
    if (a.region !== undefined && !s.regions.some((r) => r.id === a.region)) ctx.addIssue({ code: "custom", message: `action "${a.id}" names region "${a.region}", which the screen does not have`, path: ["actions", i, "region"] })
  })
})
export type DesignScreen = z.infer<typeof screenSchema>

// ---- journeys ----
export const journeyStepSchema = z.object({ ref: stepRefSchema, note: text(DESIGN_LIMITS.text).optional() }).strict()
export const journeySchema = z.object({
  key: journeyRefSchema,
  name: text(80).optional(),
  purpose: text(DESIGN_LIMITS.text),
  steps: z.array(journeyStepSchema).min(1).max(DESIGN_LIMITS.steps),
  /** The screen or action where the journey ends successfully. */
  successEnd: stepRefSchema,
  /** Processes of the server layer this journey realises. */
  implements: z.array(processRefSchema).max(10).optional(),
}).strict()
export type DesignJourney = z.infer<typeof journeySchema>

// ---- manifest, checks ----
export const APP_KINDS = ["web", "mobile", "desktop"] as const
/** block stops a screen's «готово»; warn is reported; hint is a soft suggestion (priority P2); off skips the check. */
export const SEVERITIES = ["block", "warn", "hint", "off"] as const
export type Severity = (typeof SEVERITIES)[number]
export type CheckStage = 1 | 2 | 3

/** The quality checks (section 6 of the design). Implemented later; the catalogue is the shared contract. */
export const DESIGN_CHECKS = [
  { id: "links.dangling", stage: "all", severity: "block", scope: "all", title: "Every reference points at an existing node" },
  { id: "brand.contrast", stage: 1, severity: "block", scope: "all", title: "Text on background contrast is at least 4.5 in both themes" },
  { id: "brand.accent", stage: 1, severity: "warn", scope: "all", title: "One accent colour and a limited number of type sizes" },
  { id: "brand.tokens", stage: 1, severity: "warn", scope: "all", title: "Token declarations match their layer and the roles contrast needs exist" },
  { id: "brand.rationale", stage: 1, severity: "block", scope: "all", title: "The brand says why it follows from this product and names a detail only this project has" },
  { id: "brand.complete", stage: 1, severity: "block", scope: "all", title: "The brand has a palette, fonts and 3-5 observable rules" },
  { id: "brand.effects", stage: 1, severity: "warn", scope: "all", title: "No gradient or glow tokens" },
  { id: "brand.accent-default", stage: 1, severity: "block", scope: "all", title: "The accent is not the default indigo or violet, unless the project is" },
  { id: "brand.generic", stage: 1, severity: "warn", scope: "all", title: "No default font stack or grey-plus-one-blue palette without a reason tied to the project" },
  { id: "brand.rationale-quality", stage: 1, severity: "warn", scope: "all", title: "The rationale is specific: sources named, basedOn stated, no generic phrases" },
  { id: "brand.ignores-scan", stage: 1, severity: "warn", scope: "all", title: "A brand does not ignore the colours and fonts found in the project's code without saying why" },
  { id: "component.states", stage: 1, severity: "warn", scope: "all", title: "Components describe focus and disabled" },
  { id: "screen.states", stage: 2, severity: "block", scope: "all", title: "A screen has ready (populated), loading, empty, error and edge, or a stated reason why not" },
  { id: "action.binding", stage: 2, severity: "block", scope: "all", title: "Every action is bound to a request or marked local with a reason" },
  { id: "action.outcomes", stage: 2, severity: "block", scope: "all", title: "A changing action describes success and error" },
  { id: "screen.state-quality", stage: 2, severity: "warn", scope: "all", title: "Empty and error states say something useful (an error: what, why, what to do, input kept)" },
  { id: "screen.reachable", stage: 2, severity: "warn", scope: "all", title: "Every screen is reachable" },
  { id: "journey.success", stage: 2, severity: "warn", scope: "all", title: "A journey has a successful end" },
  { id: "binding.exists", stage: 3, severity: "block", scope: "all", title: "A bound request exists in code or in the approved server plan" },
  { id: "code.raw-values", stage: 3, severity: "block", scope: "claimed-files", title: "Colours, sizes and spacing in code only through tokens" },
  { id: "code.unplanned-calls", stage: 3, severity: "block", scope: "all", title: "A screen calls no request that is not in its schema" },
  { id: "css.token-drift", stage: 3, severity: "warn", scope: "all", title: "CSS tokens match the brand: none undeclared, none drifted" },
  { id: "codegen.acceptance", stage: 3, severity: "block", scope: "claimed-files", title: "The built screen matches its frame: at most 1.5% of the pixels and 4 px per box" },
  { id: "shots.coverage", stage: 3, severity: "warn", scope: "all", title: "A screenshot of every state in the declared windows" },
  // Anti-slop lint over supplied code (src/shared/design-lint.ts). Priority P0 = block, P1 = warn, P2 = hint. Never run on the schema stages.
  { id: "lint.emoji-icon", stage: 3, severity: "block", scope: "all", title: "No emoji used as an interface icon" },
  { id: "lint.raw-hex", stage: 3, severity: "warn", scope: "all", title: "No raw hex colours outside token declarations" },
  { id: "lint.external-image", stage: 3, severity: "warn", scope: "all", title: "No placeholder images from external hosts" },
  { id: "lint.caps-tracking", stage: 3, severity: "warn", scope: "all", title: "ALL CAPS text has letter-spacing" },
  { id: "lint.invented-metric", stage: 3, severity: "warn", scope: "all", title: "No invented figures or claims without a source" },
  { id: "lint.placeholder-text", stage: 3, severity: "warn", scope: "all", title: "No lorem ipsum or placeholder copy" },
  { id: "lint.accent-overuse", stage: 3, severity: "warn", scope: "all", title: "The accent colour is used at most twice per screen" },
  { id: "lint.img-alt", stage: 3, severity: "hint", scope: "all", title: "Images carry an alt text" },
] as const
export type DesignCheckId = (typeof DESIGN_CHECKS)[number]["id"]
export const DESIGN_CHECK_IDS = DESIGN_CHECKS.map((c) => c.id) as unknown as readonly [DesignCheckId, ...DesignCheckId[]]

export const manifestSchema = z.object({
  version: z.literal(DESIGN_VERSION),
  apps: z.array(z.object({ id: slugStr, kind: z.enum(APP_KINDS), dir: text(200).optional(), framework: text(60).optional() }).strict()).max(DESIGN_LIMITS.apps),
  /** "new": layout needs an approved brand (block); "existing" (default): only a warning. */
  project: z.enum(["new", "existing"]).optional(),
  /** Per-check strictness overrides; absent = the default of DESIGN_CHECKS. */
  checks: z.record(z.enum(DESIGN_CHECK_IDS), z.enum(SEVERITIES)).optional(),
}).strict().superRefine((m, ctx) => {
  uniqueIds(m.apps, ctx, "app")
})
export type DesignManifest = z.infer<typeof manifestSchema>

/** The severity a check really has: the manifest's override, else the default. */
export function effectiveSeverity(id: DesignCheckId, manifest?: Pick<DesignManifest, "checks"> | null): Severity {
  return manifest?.checks?.[id] ?? DESIGN_CHECKS.find((c) => c.id === id)!.severity
}

// ---- approvals and claims (profile storage, not files) ----
export const APPROVAL_STAGES = ["brand", "ux"] as const
export type ApprovalStage = (typeof APPROVAL_STAGES)[number]
export const approvalSchema = z.object({
  stage: z.enum(APPROVAL_STAGES),
  /** SHA-256 (hex) of the stage content, see stageContentHash. */
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  at: z.number().int().positive(),
  /**
   * The ux stage only: SHA-256 of each file of the stage as the owner approved it (by path under `.gora/design/`). When the stage hash no
   * longer matches, this tells which screens are still the approved ones and which changed (plan_build skips a changed screen).
   * Absent in an approval made before the layout pipeline; the stage hash itself is unchanged.
   */
  files: z.record(z.string().max(300), z.string().regex(/^[0-9a-f]{64}$/)).refine((o) => Object.keys(o).length <= 600, { message: "at most 600 files" }).optional(),
}).strict()
export type DesignApproval = z.infer<typeof approvalSchema>
export const approvalsSchema = z.object({ brand: approvalSchema.optional(), ux: approvalSchema.optional() }).strict()
export type DesignApprovals = z.infer<typeof approvalsSchema>
/** approved = the stored hash equals the current content; any edit after approval gives "proposed" again. */
export function approvalStatus(approvals: DesignApprovals | null | undefined, stage: ApprovalStage, currentHash: string): "approved" | "proposed" {
  return approvals?.[stage]?.hash === currentHash ? "approved" : "proposed"
}

export const claimSchema = z.object({
  key: screenRefSchema, by: str(120), note: text(200).optional(), since: z.number().int().nonnegative(), expiresAt: z.number().int().nonnegative(),
}).strict()
export type DesignClaim = z.infer<typeof claimSchema>
export const claimActive = (c: Pick<DesignClaim, "expiresAt">, now: number): boolean => c.expiresAt > now

// ---- the `design` tool: actions and roles ----
export const DESIGN_ACTIONS = ["get", "set_brand", "set_component", "set_screen", "set_journey", "bind", "extract", "check", "impact", "refresh", "claim", "release", "attach_shot", "plan_build", "remove"] as const
export type DesignAction = (typeof DESIGN_ACTIONS)[number]
export type DesignRole = "orchestrator" | "task"
export const DESIGN_ROLE_ACTIONS: Record<DesignRole, readonly DesignAction[]> = {
  orchestrator: ["get", "set_brand", "set_component", "set_screen", "set_journey", "bind", "extract", "check", "impact", "refresh", "attach_shot", "plan_build", "remove"],
  task: ["get", "set_screen", "bind", "check", "impact", "refresh", "claim", "release", "attach_shot"],
}
/** What a task agent may change with set_screen, and only on a screen it has claimed. */
export const DESIGN_TASK_SCREEN_FIELDS = ["regions", "source"] as const
/** The short set for weak models. */
export const DESIGN_SHORT_ACTIONS: readonly DesignAction[] = ["get", "claim", "check", "attach_shot", "release"]

// ---- files: paths and keys ----
export type DesignFileKind = "manifest" | "brand" | "brandOption" | "component" | "screen" | "journey"

/** The path of an entity's file, relative to `.gora/design/`; null for a key that has no file of its own (token, action, endpoint). */
export function designFilePath(key: string): string | null {
  if (key === "brand") return "brand.json"
  const o = /^brand-option:([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(key)
  if (o) return `brand.options/${o[1]}.json`
  const p = parseDesignKey(key)
  if (!p) return null
  if (p.kind === "component") return `components/${p.slug}.json`
  if (p.kind === "screen") return `screens/${p.app}/${p.slug}.json`
  if (p.kind === "journey") return `journeys/${p.slug}.json`
  return null
}
/** The kind of file and the key its path implies; null when the path is not part of the layout. */
export function designFileOfPath(path: string): { kind: DesignFileKind; key: string | null } | null {
  const p = path.replace(/^\.?\/+/, "").replace(/^\.gora\/design\//, "")
  if (p === "design.json") return { kind: "manifest", key: null }
  if (p === "brand.json") return { kind: "brand", key: "brand" }
  let m = /^brand\.options\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/.exec(p)
  if (m) return { kind: "brandOption", key: `brand-option:${m[1]}` }
  m = /^components\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/.exec(p)
  if (m && isSlug(m[1]!)) return { kind: "component", key: componentKey(m[1]!) }
  m = /^screens\/([a-z0-9]+(?:-[a-z0-9]+)*)\/([^/]+)\.json$/.exec(p)
  if (m && isSlug(m[1]!) && isDotted(m[2]!)) return { kind: "screen", key: screenKey(m[1]!, m[2]!) }
  m = /^journeys\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/.exec(p)
  if (m && isSlug(m[1]!)) return { kind: "journey", key: journeyKey(m[1]!) }
  return null
}
/** Which approval stage a file belongs to: brand and components are stage 1, screens and journeys stage 2; the manifest and options belong to none. */
export function stageOfPath(path: string): ApprovalStage | null {
  const f = designFileOfPath(path)
  if (!f) return null
  if (f.kind === "brand" || f.kind === "component") return "brand"
  if (f.kind === "screen" || f.kind === "journey") return "ux"
  return null
}

const SCHEMAS = { manifest: manifestSchema, brand: brandSchema, brandOption: brandOptionSchema, component: componentSchema, screen: screenSchema, journey: journeySchema } as const
export type DesignFileValue = {
  manifest: DesignManifest; brand: DesignBrand; brandOption: DesignBrandOption; component: DesignComponent; screen: DesignScreen; journey: DesignJourney
}

// ---- canonical serializer ----
/** Fixed key order of every object: these first, in this order; any other key after them, alphabetically. */
const KEY_ORDER = [
  "version", "key", "id", "name", "title", "kind", "type", "role", "layer", "alias", "app", "stage", "project",
  "essence", "tone", "summary", "mood", "rationale", "why", "projectDetail", "sources", "basedOn", "archivedAt", "palette", "paletteDark", "fonts", "references", "directionRules", "route", "purpose", "prohibitions", "tokens", "typeScale", "spacing", "radii", "rules", "overrides",
  "apps", "dir", "framework", "checks", "uses", "variants", "regions", "states", "data", "actions", "steps", "successEnd", "implements",
  "value", "themes", "light", "dark", "size", "lineHeight", "weight", "family", "unit", "scale", "px", "check", "text", "label", "region", "use",
  "reads", "calls", "to", "mode", "el", "trigger", "ref", "planned", "localReason", "onSuccess", "onError", "notNeeded", "note", "source", "file",
  "bg", "surface", "fg", "muted", "border", "accent", "display", "body", "mono",
  "hash", "at", "by", "since", "expiresAt",
] as const
const ORDER_INDEX = new Map<string, number>(KEY_ORDER.map((k, i) => [k, i]))
const cmpKeys = (a: string, b: string): number => {
  const ia = ORDER_INDEX.get(a), ib = ORDER_INDEX.get(b)
  if (ia !== undefined && ib !== undefined) return ia - ib
  if (ia !== undefined) return -1
  if (ib !== undefined) return 1
  return a < b ? -1 : a > b ? 1 : 0
}
function orderValue(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(orderValue)
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {}
    for (const k of Object.keys(v as object).sort(cmpKeys)) {
      const x = (v as Record<string, unknown>)[k]
      if (x !== undefined) out[k] = orderValue(x)
    }
    return out
  }
  return v
}
/** JSON with the fixed key order, two-space indent and a trailing newline; `undefined` fields are dropped, arrays keep their order. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(orderValue(value), null, 2) + "\n"
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length

export interface DesignIssue { path: string; message: string; line?: number }
export type DesignParse<T> = { ok: true; value: T } | { ok: false; issues: DesignIssue[] }

const fmtPath = (p: readonly (string | number)[]) => p.map((x) => (typeof x === "number" ? `[${x}]` : `.${x}`)).join("").replace(/^\./, "")

/** The 1-based line a JSON syntax error is on (V8 reports a position or a line and column). */
function syntaxErrorLine(text: string, message: string): number | undefined {
  const lc = /line (\d+) column (\d+)/.exec(message)
  if (lc) return Number(lc[1])
  const pos = /position (\d+)/.exec(message)
  if (pos) return text.slice(0, Number(pos[1])).split("\n").length
  // some messages carry only a snippet around the bad token: point at the line where that snippet starts
  const snip = /^Unexpected token '.', (?:\.\.\.)?"([\s\S]*?)(?:\.\.\.)?" is not valid JSON$/.exec(message)
  const at = snip?.[1] ? text.indexOf(snip[1].replace(/^"/, "")) : -1
  return at >= 0 ? text.slice(0, at).split("\n").length : undefined
}
/** Best effort: the line of the last named key of an issue path, so a hand-fixed file points at the place. */
function issueLine(text: string, path: readonly (string | number)[]): number | undefined {
  for (let i = path.length - 1; i >= 0; i--) {
    const seg = path[i]
    if (typeof seg !== "string") continue
    const idx = text.indexOf(`"${seg}"`)
    if (idx >= 0) return text.slice(0, idx).split("\n").length
  }
  return undefined
}

/**
 * Parse and validate one file. `path` (relative to `.gora/design/`), when given, is checked against the key inside the file.
 * Never throws: a bad file is `{ ok: false, issues }` (with a line where it can be found), so the graph keeps working and the file
 * is listed as a gap.
 */
export function parseDesignFile<K extends DesignFileKind>(kind: K, content: string, path?: string): DesignParse<DesignFileValue[K]> {
  if (byteLength(content) > DESIGN_LIMITS.fileBytes) return { ok: false, issues: [{ path: "", message: `file is larger than ${DESIGN_LIMITS.fileBytes} bytes` }] }
  let raw: unknown
  try {
    raw = JSON.parse(content)
  } catch (e) {
    const message = e instanceof Error ? e.message : "invalid JSON"
    const line = syntaxErrorLine(content, message)
    return { ok: false, issues: [{ path: "", message: `invalid JSON: ${message}`, ...(line ? { line } : {}) }] }
  }
  const parsed = SCHEMAS[kind].safeParse(raw)
  if (!parsed.success) {
    return { ok: false, issues: parsed.error.issues.slice(0, 20).map((i) => ({ path: fmtPath(i.path), message: i.message, ...(issueLine(content, i.path) ? { line: issueLine(content, i.path)! } : {}) })) }
  }
  const value = parsed.data as DesignFileValue[K]
  if (path !== undefined) {
    const f = designFileOfPath(path)
    const key = (value as { key?: string }).key
    if (!f || f.kind !== kind) return { ok: false, issues: [{ path: "", message: `the path ${path} is not a ${kind} file` }] }
    if (f.key !== null && f.key !== key) return { ok: false, issues: [{ path: "key", message: `key ${key} does not match the path ${path} (expected ${f.key})`, ...(issueLine(content, ["key"]) ? { line: issueLine(content, ["key"])! } : {}) }] }
  }
  return { ok: true, value }
}

/** Validate and write one entity in canonical form; refuses what parseDesignFile would refuse (including 64 KB). */
export function serializeDesignFile<K extends DesignFileKind>(kind: K, value: unknown): { ok: true; text: string; value: DesignFileValue[K] } | { ok: false; issues: DesignIssue[]; total?: number } {
  const parsed = SCHEMAS[kind].safeParse(value)
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.slice(0, 60).map((i) => ({ path: fmtPath(i.path), message: i.message })), total: parsed.error.issues.length }
  const text = canonicalJson(parsed.data)
  if (byteLength(text) > DESIGN_LIMITS.fileBytes) return { ok: false, issues: [{ path: "", message: `file would be larger than ${DESIGN_LIMITS.fileBytes} bytes` }] }
  return { ok: true, text, value: parsed.data as DesignFileValue[K] }
}

// ---- model, collection limits ----
export interface DesignModel {
  manifest?: DesignManifest | null
  brand?: DesignBrand | null
  components: readonly DesignComponent[]
  screens: readonly DesignScreen[]
  journeys: readonly DesignJourney[]
}

/** Entities of a whole model over the project limits; empty when within them. */
export function designLimitIssues(model: DesignModel): string[] {
  const out: string[] = []
  const tokens = (model.brand?.tokens.length ?? 0) + (model.brand?.overrides ?? []).reduce((n, o) => n + o.tokens.length, 0)
  if (model.screens.length > DESIGN_LIMITS.screens) out.push(`${model.screens.length} screens (limit ${DESIGN_LIMITS.screens})`)
  if (model.components.length > DESIGN_LIMITS.components) out.push(`${model.components.length} components (limit ${DESIGN_LIMITS.components})`)
  if (tokens > DESIGN_LIMITS.tokens) out.push(`${tokens} tokens (limit ${DESIGN_LIMITS.tokens})`)
  if (model.journeys.length > DESIGN_LIMITS.journeys) out.push(`${model.journeys.length} journeys (limit ${DESIGN_LIMITS.journeys})`)
  return out
}

// ---- derived links ----
export const DESIGN_RELATIONS = ["uses", "contains", "navigates", "reads", "calls", "steps", "implements", "aliases"] as const
export type DesignRelation = (typeof DESIGN_RELATIONS)[number]
export interface DesignLink {
  from: string
  relation: DesignRelation
  to: string
  /** navigates: the action that leads there. */
  via?: string
  /** The target is declared as planned (not yet in code or in the server plan). */
  planned?: boolean
}
export const designLinkKey = (l: Pick<DesignLink, "from" | "relation" | "to" | "via">): string => `link:${l.from}>${l.relation}>${l.to}${l.via ? `#${l.via}` : ""}`

/**
 * The relations of the design model, computed from the references inside its entities (there is no stored link list):
 *   token → token: aliases (a slot token)       component → token / component: uses        screen → component: contains (regions)
 *   screen → screen: navigates (via the action) screen → endpoint: reads (data)
 *   action → endpoint: calls                    journey → screen / action: steps       journey → process: implements
 * Sorted by link key, duplicates dropped. A link to a node that does not exist is still returned: `findDanglingLinks` reports it.
 */
export function deriveLinks(model: Pick<DesignModel, "components" | "screens" | "journeys"> & Partial<Pick<DesignModel, "brand">>): DesignLink[] {
  const out = new Map<string, DesignLink>()
  const add = (l: DesignLink) => { if (!out.has(designLinkKey(l))) out.set(designLinkKey(l), l) }
  const target = (ref: string): string => (parseDesignKey(ref)?.kind === "endpoint" ? parseDesignKey(ref)!.key : ref.trim())
  for (const t of [...(model.brand?.tokens ?? []), ...(model.brand?.overrides ?? []).flatMap((o) => o.tokens)]) if (t.alias) add({ from: t.key, relation: "aliases", to: t.alias })
  for (const c of model.components) for (const u of c.uses ?? []) add({ from: c.key, relation: "uses", to: u })
  for (const s of model.screens) {
    for (const r of s.regions) for (const u of r.uses) add({ from: s.key, relation: "contains", to: u })
    for (const d of s.data) add({ from: s.key, relation: "reads", to: target(d.reads), ...(d.planned ? { planned: true } : {}) })
    for (const a of s.actions) {
      const ak = actionKey(s.key, a.id)
      if (a.kind === "navigate" && a.to) add({ from: s.key, relation: "navigates", to: a.to, via: ak })
      if (a.kind === "mutate" && a.calls) add({ from: ak, relation: "calls", to: target(a.calls), ...(a.planned ? { planned: true } : {}) })
    }
  }
  for (const j of model.journeys) {
    for (const st of j.steps) add({ from: j.key, relation: "steps", to: st.ref })
    for (const p of j.implements ?? []) add({ from: j.key, relation: "implements", to: p })
  }
  return [...out.values()].sort((a, b) => (designLinkKey(a) < designLinkKey(b) ? -1 : designLinkKey(a) > designLinkKey(b) ? 1 : 0))
}

/** Every key of the design layer that a link may point at, from the model alone (endpoints and processes are not here). */
export function designNodeKeys(model: Pick<DesignModel, "brand" | "components" | "screens" | "journeys">): Set<string> {
  const keys = new Set<string>()
  for (const t of model.brand?.tokens ?? []) keys.add(t.key)
  for (const o of model.brand?.overrides ?? []) for (const t of o.tokens) keys.add(t.key)
  for (const c of model.components) keys.add(c.key)
  for (const s of model.screens) {
    keys.add(s.key)
    for (const a of s.actions) keys.add(actionKey(s.key, a.id))
  }
  for (const j of model.journeys) keys.add(j.key)
  return keys
}

/**
 * Links whose target does not exist (check `links.dangling`). `external` answers for endpoint: and process: targets (the server
 * layer); without it those are not judged.
 */
export function findDanglingLinks(model: DesignModel, external?: (key: string) => boolean): DesignLink[] {
  const nodes = designNodeKeys(model)
  return deriveLinks(model).filter((l) => {
    const kind = parseDesignKey(l.to)?.kind
    if (kind === "endpoint" || kind === "process") return external ? !external(l.to) : false
    return !nodes.has(l.to)
  })
}

/** Everything that reaches `key` through links, walking them backwards (who is hit when `key` changes). Endpoints/tokens as the start work too. */
export function dependentsOf(links: readonly DesignLink[], key: string): string[] {
  const back = new Map<string, string[]>()
  for (const l of links) {
    const via = [l.from]
    // a navigation action also hits its screen
    if (l.via) via.push(l.via)
    back.set(l.to, [...(back.get(l.to) ?? []), ...via])
  }
  const seen = new Set<string>([key])
  const queue = [key]
  while (queue.length) {
    for (const p of back.get(queue.shift()!) ?? []) {
      if (seen.has(p)) continue
      seen.add(p)
      queue.push(p)
    }
  }
  seen.delete(key)
  return [...seen].sort()
}

/** Screens nothing leads to: no navigation and no journey step points at them (a candidate for `screen.reachable`; the entry route is the owner's to know). */
export function unreachableScreens(model: Pick<DesignModel, "screens" | "journeys">): string[] {
  const reached = new Set<string>()
  for (const l of deriveLinks({ components: [], screens: model.screens, journeys: model.journeys })) {
    if (l.relation === "navigates") reached.add(l.to)
    if (l.relation === "steps") { const s = screenOfKey(l.to); if (s) reached.add(s) }
  }
  return model.screens.map((s) => s.key).filter((k) => !reached.has(k))
}

// ---- stage content hash ----
const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
/** SHA-256 of a string (UTF-8), hex. Pure, so the renderer and the server compute the same approval hash. */
export function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input)
  const len = bytes.length
  const padded = new Uint8Array(((len + 9 + 63) >> 6) << 6)
  padded.set(bytes)
  padded[len] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 8, Math.floor((len * 8) / 0x100000000))
  view.setUint32(padded.length - 4, (len * 8) >>> 0)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4)
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3)
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10)
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!]
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K256[i]! + w[i]!) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0
  }
  return [...h].map((x) => x.toString(16).padStart(8, "0")).join("")
}

/**
 * The hash an approval records: SHA-256 over the files of the stage (brand = brand.json and components, ux = screens and journeys),
 * sorted by path, each as "path\n<content>\n". Any edit after approval changes it, so the stage goes back to "proposed".
 */
export function stageContentHash(stage: ApprovalStage, files: readonly { path: string; content: string }[]): string {
  const norm = (p: string) => p.replace(/^\.?\/+/, "").replace(/^\.gora\/design\//, "")
  const own = files.filter((f) => stageOfPath(f.path) === stage).map((f) => ({ path: norm(f.path), content: f.content }))
  own.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return sha256Hex(own.map((f) => `${f.path}\n${f.content}\n`).join(""))
}
