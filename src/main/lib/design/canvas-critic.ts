/** The independent critic of the `canvas` tool (HARNESS-DIAG П5): the rubric a reviewer with eyes gets, the prompt, and the reading of its answer. */

import { CANVAS_CRAFT_RULES } from "../../../shared/design-canvas/skill"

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

export function criticPrompt(input: { boards: Array<{ id: string; name: string }>; brief: string; lint: string[] }): string {
  return [
    `Boards in the pictures (in this order, left to right, top to bottom): ${input.boards.map((b) => `${b.name} (#${b.id})`).join(", ")}.`,
    input.brief ? `Brief: ${input.brief.slice(0, 3000)}` : "No brief was given: judge the screens as an app a person uses with one hand on a phone.",
    input.lint.length ? `The automatic check already reports (do not repeat these unless the picture shows more):\n${input.lint.slice(0, 40).join("\n")}` : "The automatic check reports nothing.",
    "The first picture is the light theme, the second the dark theme.",
  ].join("\n\n")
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
