/**
 * The exact shape of a brand as the validator (`brandSchema` in shared/design.ts) checks it, written for the agent that has to fill it in:
 * every key of every item, its unit, its limit and whether it is required, plus one short valid example. The limits come from DESIGN_LIMITS;
 * `__tests__/brand-format.test.ts` fails when this text and the schema drift (the example must pass the validator, every required key is named).
 */
import { DESIGN_LIMITS as L, RULE_CHECKS, BRAND_BASED_ON, TOKEN_TYPES, COLOR_ROLES, TOKEN_LAYERS } from "../../../shared/design"

/** The brand keys the validator requires (an array may be empty); the test probes the schema for this list. */
export const BRAND_REQUIRED_KEYS = ["essence", "tone", "prohibitions", "tokens", "typeScale", "radii", "rules"] as const
/** Keys without which the brand is written but blocked (`brand.complete`). */
export const BRAND_IDENTITY_KEYS = ["summary", "palette", "paletteDark", "fonts", "mood", "directionRules", "rationale"] as const

// i18n-ignore: instructions for the model
export const BRAND_SHAPE_GUIDE = [
  "BRAND SHAPE for set_brand data (the object is strict: a key not listed here is refused, so no `name`, no `value` on a type step or radius).",
  `REQUIRED: ${BRAND_REQUIRED_KEYS.join(", ")} (the last five are arrays, [] is fine), and for an unblocked brand also ${BRAND_IDENTITY_KEYS.join(", ")}. Optional: spacing, references, overrides.`,
  `essence: string <= ${L.long}. tone: string <= ${L.long}. summary: string 1-200. mood: string 1-120. references?: up to 6 strings <= 200.`,
  "palette and paletteDark: object with ALL six keys bg, surface, fg, muted, border, accent, each an OKLch string \"oklch(L C H)\" (L 0-1, C 0-0.5, H 0-360). No hex here.",
  "fonts: {display: string 1-80, body: string 1-80, mono?: string 1-80} (family names).",
  `directionRules: 3 to 5 strings, each 1-200, each observable on a finished screen; for a site that sells or tells one of them says how its pictures look (subject, light, palette, texture). prohibitions: up to ${L.prohibitions} strings, each 1-200.`,
  `typeScale: up to ${L.typeScale} items {id: slug (lowercase, digits, hyphens), size: PIXELS 8-160, lineHeight: unitless MULTIPLIER 0.8-3 (1.5, never 24), weight: integer 100-900, family?: sans|serif|mono|display, use?: string <= 120}. id, size, lineHeight and weight are required. ids are unique.`,
  `spacing (optional): {unit: px 1-32, scale: 1-24 numbers of px, each 0-512}. radii: up to ${L.radii} items {id: slug, px: number 0-999}; both keys required; ids unique.`,
  `rules: up to ${L.rules} items {id: slug, text: string 1-${L.text}, check?: ${RULE_CHECKS.join("|")}}; ids unique.`,
  `tokens: up to ${L.tokens} items {key: "token:<group>.<name>", type: ${TOKEN_TYPES.join("|")}, role?: ${COLOR_ROLES.join(" ")} (colour only), layer?: ${TOKEN_LAYERS.join("|")}, value?: string <= 200, themes?: {light, dark} hex #rrggbb, alias?: token key (slot layer only), note?: <= ${L.text}}. A colour token has themes and no value; every other type has value and no themes. [] is valid. Every colour token is on the canvas under its own name: token:color.cover-fg is $coverFg.`,
  `rationale: {why: string <= ${L.long} (why THIS product leads to these decisions), projectDetail: string <= ${L.long} (a detail only this project has), sources: up to 20 strings <= 300 (what you read), basedOn: ${BRAND_BASED_ON.join("|")}}. Keep each text field short: one or two sentences.`,
  "The whole brand file must stay under 64 KB. A failed set_brand lists ALL problems at once; fix them together and call again. Checks between fields (duplicate ids, token aliases) run once the shape is right.",
].join("\n")

/** A short complete brand that passes the validator; generic on purpose (a made-up timesheet tool), never a real project. */
export const BRAND_EXAMPLE = {
  essence: "A calm, exact tool for people who log hours every day.",
  tone: "Plain and brief; numbers first, no cheering.",
  summary: "Quiet paper-and-ink look for a daily timesheet tool.",
  mood: "calm, precise, warm paper",
  palette: { bg: "oklch(0.98 0.01 90)", surface: "oklch(0.995 0.005 90)", fg: "oklch(0.25 0.02 60)", muted: "oklch(0.55 0.02 70)", border: "oklch(0.9 0.01 85)", accent: "oklch(0.58 0.14 40)" },
  paletteDark: { bg: "oklch(0.2 0.01 60)", surface: "oklch(0.25 0.012 60)", fg: "oklch(0.95 0.01 90)", muted: "oklch(0.7 0.015 80)", border: "oklch(0.35 0.012 60)", accent: "oklch(0.72 0.13 45)" },
  fonts: { display: "Fraunces", body: "Inter", mono: "JetBrains Mono" },
  directionRules: ["One accent colour, at most twice per screen", "Numbers use the mono font and align right", "Entries are separated by 1px borders"],
  prohibitions: ["No stock photos of people at laptops", "No emoji in labels"],
  tokens: [{ key: "token:color.accent", type: "color", role: "accent", themes: { light: "#c2562f", dark: "#e08a5f" } }, { key: "token:space.base", type: "spacing", value: "4px" }],
  typeScale: [{ id: "body", size: 15, lineHeight: 1.5, weight: 400 }, { id: "title", size: 28, lineHeight: 1.2, weight: 600, family: "display" }],
  spacing: { unit: 4, scale: [4, 8, 12, 16, 24, 32] },
  radii: [{ id: "control", px: 6 }, { id: "card", px: 10 }],
  rules: [{ id: "one-accent", text: "One accent colour, at most twice per screen" }],
  rationale: {
    why: "People open it many times a day to log hours, so it must be quiet and fast to scan.",
    projectDetail: "Entries are columns of durations, so numbers get their own aligned mono style.",
    sources: ["README.md", "src/app/timesheet.tsx"],
    basedOn: "new",
  },
}

/** What a missing brand or a refused set_brand carries: the shape plus the example, so the next call can be right. */
export const BRAND_HELP = `${BRAND_SHAPE_GUIDE}\nEXAMPLE (valid): ${JSON.stringify(BRAND_EXAMPLE)}`
