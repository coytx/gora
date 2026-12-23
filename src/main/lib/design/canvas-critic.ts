/** The independent critic of the `canvas` tool (HARNESS-DIAG П5): the rubric a reviewer with eyes gets, the prompt, and the reading of its answer. */

import type { Board } from "../../../shared/design-canvas/model"
import { MAX_BLOCKS, MAX_PLACES, planOf, type DesignPlan } from "../../../shared/design-canvas/plan"
import { CANVAS_CRAFT_RULES, CANVAS_PAGE_RULES } from "../../../shared/design-canvas/skill"
import { isUiKitBoard } from "../../../shared/design-canvas/uikit"

// i18n-ignore: instructions for the reviewing model
export const CRITIC_RUBRIC = [
  "You are an independent design reviewer of phone and web screens drawn on a canvas by another agent. You did not draw them and you owe the author nothing.",
  "You get contact sheets or pictures of the boards in the light theme and then in the dark theme, the brief, and the output of the automatic layout check.",
  "Look at the pictures, not at the text. Judge only what you see. Check, in this order:",
  "1. Flow: one main action per screen, nothing that contradicts itself (a chat that waits and works at once), no dead ends.",
  "2. Hierarchy: what is first, second, third by weight and size; is there one accent.",
  "3. Grid and alignment: a straight left edge, equal margins (16), content not stuck to the screen edge, the bottom bar at the bottom, a floating button in the corner and not in the flow.",
  "4. Consistency across boards: the same element looks the same everywhere (bars, buttons, list rows, counters, icons with one meaning).",
  "5. Type: few sizes, readable (12 px and below is a defect), headings differ from body.",
  "6. States and emptiness: no half-empty screens, long text clipped, tap targets under 44 px, unclear icons.",
  "7. Both themes: contrast, nothing lost in dark.",
  `The author works by these rules (the skill canvas-design); a break of one is at least major, and inventing nothing counts too:\n${CANVAS_CRAFT_RULES.map((r) => `- ${r}`).join("\n")}`,
  "Severity: blocker = the screen looks broken or cannot be used (overlap, clipped, in the wrong place, unreadable); major = visibly wrong or inconsistent; minor = polish.",
  'Answer with ONLY a JSON object: {"summary":"one or two sentences","findings":[{"board":"<board id or null>","severity":"blocker|major|minor","what":"what is wrong, with the node id if you know it","fix":"the change to make"}]}. At most 30 findings, the worst first. No prose outside the JSON.',
].join("\n")

/** For a page as wide as a desktop: neat is not enough, it has to be worth looking at. */
// i18n-ignore: instructions for the reviewing model
export const CRITIC_PAGE_RUBRIC = [
  "Depth of content, on every board: a block that is only an outline of the thing is major. A field to post with that takes nothing but text, a list of equal rows of one kind, an item with no actions, a chart with no axes: name what real data and actions are missing and where they go.",
  "Some boards are pages of a website. First say to yourself which kind each one is. A working tool (tables, settings, a dashboard) is judged by the list above only.",
  "A page that sells or tells (a landing, the front page of a media or a shop, a product, a game, an event) is judged as an art director would, and this comes FIRST; for such a page a picture that bleeds, type that is cropped and planes that overlap are means, not mistakes:",
  "A. Is there one image the page is remembered by? Flat or one-colour boxes where pictures belong, a page with no picture at all: blocker.",
  "B. Depth and light: planes in front of each other, one light, pictures in one palette; or everything on one flat plane (major).",
  "C. Contrast of scale: something really large next to something small and exact; or every heading of nearly the same size (major).",
  "Names set in plain text or a letter in a square where a drawn logo or emblem belongs (projects, games, coins, teams): major; say what the mark should show.",
  "D. Rhythm: neighbouring sections differ; or one row of equal cards after another (major).",
  "E. Belonging: with the logo covered it could be any site made by a template (major). Say what of this product's own world is missing.",
  "In `fix` give the concrete change: what the picture shows, how big, what goes behind and in front.",
  `The author's rules for such pages:\n${CANVAS_PAGE_RULES.map((r) => `- ${r}`).join("\n")}`,
].join("\n")
export const PAGE_FROM = 900

/** Before the art director the customer speaks: a screen can be neat and still say nothing to the person it is for. */
// i18n-ignore: instructions for the reviewing model
export const CRITIC_CUSTOMER_RUBRIC = [
  "FIRST be the customers. For each person of the plan look at the first screen for 5 seconds, as someone who came by chance and owes nothing. Say to yourself in their words: what is this, what is in it for me, what do I press, why would I stay, why would I come back tomorrow. What you cannot answer from the picture alone is a finding; do not fill it in from the plan.",
  "- What it is or what it gives is not clear in 5 seconds: blocker. No single next step, or several that shout equally: blocker.",
  `- Too much at once: a navigation of more than ${MAX_PLACES}-7 places, several rows of tabs and filters over a list, more than ${MAX_BLOCKS} blocks of equal weight: blocker. Name what to cut and where it goes. Fewer things done large beat many small ones.`,
  "- Thin and dull: small equal cards, no lead, no picture that makes one want to look, numbers and words that could be on any site: major, a blocker on a page that sells.",
  "- No reason to trust, no answer to the fear named in the plan, nothing that brings the person back: major.",
  "- A small screen is not the large one squeezed. On the phone picture: is the one thing on the first screen, is the main action under the thumb, is the navigation 3-5 places, what of the large one was dropped or folded? A phone board that is the same column of everything: blocker.",
  "Would you show this to the owner as finished work of a good studio? If not, there is at least one major that says why, with the change that would make it so.",
].join("\n")

/** An element in the UI kit, before any screen has it. */
// i18n-ignore: instructions for the reviewing model
export const CRITIC_KIT_RUBRIC = [
  "The boards are the UI KIT of the project: elements (components) that will stand on every screen, not screens. Judge each element and the set; the parts about flow, first screen, pages and navigation do not apply.",
  "- Beautiful by itself: proportion, one clear first thing, air, real content in it. A plain box with a label is a major: say what would give it character from this product's own world.",
  "- The brand: its colours by role, its type, its shapes, its mood (given below). An element that would fit any site: major.",
  "- One family: the same radius, border, shadow, height of controls, type sizes, icon weight and inner spacing in all of them. Name the two elements that disagree and which one is right. The same thing made twice: major.",
  "- Alive: the states a person meets (hover or pressed, chosen, disabled, loading, long text, no picture). Missing for a control: major.",
  "- On a phone: does it hold at 358 px wide, is what one presses 44 px high there.",
].join("\n")
/** The rubric for these boards: the kit's for the UI kit; for screens the customer first, and the page part when one of them is as wide as a page. */
export function criticRubric(boards: readonly Board[]): string {
  if (boards.length > 0 && boards.every(isUiKitBoard)) return `${CRITIC_RUBRIC}\n\n${CRITIC_KIT_RUBRIC}`
  return [CRITIC_RUBRIC, CRITIC_CUSTOMER_RUBRIC, ...(boards.some((b) => (b.nodes[0]?.w ?? 0) >= PAGE_FROM) ? [CRITIC_PAGE_RUBRIC] : [])].join("\n\n")
}

/** The plan in the critic's hands: who looks, what they were promised, what this screen owes them. */
function planText(plan: DesignPlan, boards: ReadonlyArray<{ name: string; screen?: string }>): string {
  const screens = [...new Set(boards.map((b) => planOf(plan, b)).filter((s) => s !== undefined))]
  return [
    `The plan of the author (${plan.kind === "tool" ? "a tool people work in: judge clarity and speed, not posters" : "a page that has to win somebody"}). Promise: ${plan.promise}. Places of the navigation: ${plan.places.join(", ")}.`,
    ...plan.people.map((p) => `Person: ${p.who}; comes from ${p.from}; asks: ${p.question}; fears: ${p.fear}; returns for: ${p.back}.`),
    ...screens.map((s) => `Screen ${s.name || s.screen}: in 5 seconds: ${s.seconds5}; the one step: ${s.action}; blocks: ${s.blocks.map((b) => `${b.name} (${b.why})`).join("; ")}${s.cut.length ? `; left out: ${s.cut.join("; ")}` : ""}.`),
  ].join("\n").slice(0, 6000)
}

export function criticPrompt(input: { boards: Array<{ id: string; name: string; screen?: string }>; brief: string; lint: string[]; plan?: DesignPlan | null; brand?: string; pictures?: string[] }): string {
  return [
    `Boards in the pictures (in this order, left to right, top to bottom): ${input.boards.map((b) => `${b.name} (#${b.id})`).join(", ")}.`,
    input.plan ? planText(input.plan, input.boards) : "",
    input.brand ? `The brand: ${input.brand.slice(0, 8000)}` : "",
    input.brief ? `Brief: ${input.brief.slice(0, 3000)}` : input.plan ? "" : "No brief was given: judge the screens as an app a person uses with one hand on a phone.",
    input.lint.length ? `The automatic check already reports (do not repeat these unless the picture shows more):\n${input.lint.slice(0, 40).join("\n")}` : "The automatic check reports nothing.",
    input.pictures?.length ? `The pictures, in order: ${input.pictures.map((p, i) => `${i + 1}. ${p}`).join("; ")}.` : "The first picture is the light theme, the second the dark theme.",
  ].filter(Boolean).join("\n\n")
}

export interface CriticFinding { board: string | null; severity: "blocker" | "major" | "minor"; what: string; fix: string }

/** Read the answer: JSON anywhere in the text; a finding with an unknown severity is a major, an unknown board is a general finding. */
export function parseCritic(text: string, boardIds: readonly string[]): { summary: string; findings: CriticFinding[]; raw?: string } {
  const start = text.indexOf("{"), end = text.lastIndexOf("}")
  if (start >= 0 && end > start) {
    try {
      const j = JSON.parse(text.slice(start, end + 1)) as { summary?: unknown; findings?: unknown }
      const list = Array.isArray(j.findings) ? j.findings : []
      const findings: CriticFinding[] = list.filter((f): f is Record<string, unknown> => typeof f === "object" && f !== null).map((f) => {
        const sev = String(f.severity ?? "").toLowerCase()
        const board = typeof f.board === "string" && boardIds.includes(f.board.replace(/^#/, "")) ? f.board.replace(/^#/, "") : null
        return { board, severity: sev === "blocker" || sev === "minor" ? sev : "major", what: String(f.what ?? "").slice(0, 400), fix: String(f.fix ?? "").slice(0, 400) } as CriticFinding
      }).filter((f) => f.what)
      return { summary: typeof j.summary === "string" ? j.summary.slice(0, 600) : "", findings: findings.slice(0, 40) }
    } catch { /* falls through */ }
  }
  return { summary: text.slice(0, 300), findings: [], raw: text }
}
