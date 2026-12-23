/**
 * The plan an agent must have before it draws a screen: who comes, what they want and fear, what the product promises them, the few places of
 * the navigation, and for every screen its blocks with the reason each one is there. It lives beside the canvas (`plan.json`), the `canvas`
 * tool refuses a new screen without it, the critic judges the pictures as the people named in it, and `status=review` needs the screens in
 * the sizes it names. Rules in a text get skipped; a refused call does not. Pure TypeScript.
 */
import type { Board } from "./model"

/** More places than this and nobody reads the menu. */
export const MAX_PLACES = 5
export const MAX_BLOCKS = 9
/** Screens of one plan. More is refused with a message: a plan cut short in silence loses other people's screens. */
export const MAX_PLAN_SCREENS = 400
/** From this width a board is a page on a computer. */
const WIDE = 700

export interface PlanPerson { who: string; from: string; question: string; fear: string; back: string }
export interface PlanBlock { name: string; why: string }
export interface PlanScreen { screen: string; name: string; seconds5: string; action: string; blocks: PlanBlock[]; cut: string[] }
export type PlanSize = "phone" | "web"
export interface DesignPlan { kind: "page" | "tool"; sizes: PlanSize[]; promise: string; people: PlanPerson[]; places: string[]; screens: PlanScreen[] }

// i18n-ignore: agent-facing text
export const PLAN_TEMPLATE = `plan {plan:{kind:"page|tool", sizes:["phone","web"], promise:"one line a stranger understands in 5 seconds", people:[{who, from:"where they come from", question:"what they came to find out", fear:"what stops them", back:"what brings them back tomorrow"}], places:["at most ${MAX_PLACES} places of the navigation"], screens:[{screen:"screen:web/home", name:"how its boards are called", seconds5:"what is understood on the first screen without scrolling", action:"the one step", blocks:[{name, why:"which question, wish or fear of which person it serves"}], cut:["what was left out, and where it lives now"]}]}}`

const str = (v: unknown, max = 400): string => (typeof v === "string" ? v.trim().slice(0, max) : "")
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const obj = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {})

/** The name of a screen without its size: «Главная · телефон» and «Главная · компьютер» are one screen. */
export const screenBase = (name: string): string => name.split(/\s+[·|/—–-]\s+|\s*\(/)[0]!.trim().toLowerCase()

/** The plan of one screen: by its key, else by the name it was given. */
export function planOf(plan: DesignPlan, ref: { screen?: string; name?: string }): PlanScreen | undefined {
  return (ref.screen ? plan.screens.find((s) => s.screen === ref.screen) : undefined) ?? (ref.name ? plan.screens.find((s) => [s.name, s.screen].some((n) => n !== "" && screenBase(n) === screenBase(ref.name!))) : undefined)
}

/** Reads what the agent gave over what is there (a screen replaces the one with the same key) and says everything that is missing. */
export function mergePlan(input: unknown, old: DesignPlan | null): { plan: DesignPlan; problems: string[] } {
  const o = obj(input)
  const problems: string[] = []
  const kind = o.kind === "page" || o.kind === "tool" ? o.kind : (old?.kind ?? "page")
  if (o.kind !== undefined && o.kind !== kind) problems.push("kind is page (it has to win somebody) or tool (people work in it)")
  const sizesIn = list(o.sizes).filter((s): s is PlanSize => s === "phone" || s === "web")
  const sizes: PlanSize[] = sizesIn.length ? [...new Set(sizesIn)] : (old?.sizes ?? ["phone", "web"])
  const promise = str(o.promise, 160) || old?.promise || ""
  if (promise.length < 12) problems.push("promise: one line a stranger understands in 5 seconds, in the customer's words")
  else if (promise.length > 110) problems.push(`promise is ${promise.length} characters: 110 is the most, nobody reads a paragraph in 5 seconds`)

  const people: PlanPerson[] = o.people === undefined ? (old?.people ?? []) : list(o.people).slice(0, 5).map((p) => { const x = obj(p); return { who: str(x.who, 160), from: str(x.from, 200), question: str(x.question, 240), fear: str(x.fear, 240), back: str(x.back, 240) } })
  if (people.length < 2) problems.push("people: 2 to 4 kinds of people who really come here")
  if (people.length > 4) problems.push("people: more than 4 is nobody in particular")
  people.forEach((p, i) => { const gone = (["who", "from", "question", "fear", "back"] as const).filter((k) => p[k].length < 4); if (gone.length) problems.push(`people[${i}] ${p.who || "?"}: say ${gone.join(", ")}`) })

  const places = o.places === undefined ? (old?.places ?? []) : list(o.places).map((x) => str(typeof x === "string" ? x : obj(x).name, 60)).filter(Boolean)
  if (!places.length) problems.push(`places: the navigation, at most ${MAX_PLACES} places named as the customer would say them`)
  if (places.length > MAX_PLACES) problems.push(`places: ${places.length} is a list nobody reads, ${MAX_PLACES} is the most. Group them by what a person comes to do; the rest lives inside a place, behind one «more», or in the search`)

  const screens = new Map((old?.screens ?? []).map((s) => [s.screen, s] as const))
  list(o.screens).slice(0, MAX_PLAN_SCREENS + 1).forEach((v, i) => {
    const x = obj(v)
    const s: PlanScreen = {
      screen: str(x.screen, 120), name: str(x.name, 120), seconds5: str(x.seconds5, 300), action: str(x.action, 160),
      blocks: list(x.blocks).slice(0, 30).map((b) => ({ name: str(obj(b).name, 120), why: str(obj(b).why, 300) })), cut: list(x.cut).map((c) => str(c, 200)).filter(Boolean).slice(0, 40),
    }
    const at = `screens[${i}] ${s.screen || "?"}`
    if (!s.screen) { problems.push(`${at}: give screen (its key screen:app/slug or its name)`); return }
    if (s.seconds5.length < 12) problems.push(`${at}: seconds5, what a person understands on the first screen without scrolling`)
    if (s.action.length < 3) problems.push(`${at}: action, the one step this screen is for`)
    if (!s.blocks.length) problems.push(`${at}: blocks, each with its why`)
    const empty = s.blocks.filter((b) => !b.name || b.why.length < 12).map((b) => b.name || "?")
    if (empty.length) problems.push(`${at}: no reason for ${empty.join(", ")}. A block without a reason for the customer is not drawn`)
    if (s.blocks.length > MAX_BLOCKS) problems.push(`${at}: ${s.blocks.length} blocks, ${MAX_BLOCKS} is the most. Keep the ones a person would miss, name the rest in cut`)
    screens.set(s.screen, s)
  })
  if (screens.size > MAX_PLAN_SCREENS) problems.push(`screens: ${MAX_PLAN_SCREENS} is the most one plan holds, nothing was saved`)
  return { plan: { kind, sizes, promise, people, places, screens: [...screens.values()] }, problems }
}

/** Null for anything that is not a plan (a file edited by hand, an older format). */
export function parsePlan(text: string | null): DesignPlan | null {
  if (!text) return null
  try {
    const { plan, problems } = mergePlan(JSON.parse(text), null)
    return problems.length ? null : plan
  } catch {
    return null
  }
}

const isWide = (b: Pick<Board, "nodes">): boolean => (b.nodes[0]?.w ?? 0) >= WIDE
/** The same screen in its other size: the same key, else the same name before its size. */
export function pairOf(board: Board, boards: readonly Board[]): Board | undefined {
  const others = boards.filter((b) => b !== board && b.header.id !== board.header.id && b.header.page !== "kit" && isWide(b) !== isWide(board))
  return (board.header.screen ? others.find((b) => b.header.screen === board.header.screen) : undefined) ?? others.find((b) => screenBase(b.header.name) === screenBase(board.header.name))
}

/** Rounds of the critic after which the remaining majors are the owner's to see, not the agent's to chase. */
export const CRITIC_ROUNDS = 3
/** What the plan asks of a screen before it is shown to the owner, beyond the layout check and the pictures. */
export function planGate(board: Board, boards: readonly Board[], plan: DesignPlan | null, rev: string): string[] {
  const out: string[] = []
  if (!plan) return ["there is no plan of the product yet: canvas plan {plan:{..}} (people, promise, places, blocks with their reason)"]
  if (!planOf(plan, { screen: board.header.screen, name: board.header.name })) out.push(`the plan says nothing about this screen: plan {plan:{screens:[{screen:"${board.header.screen ?? board.header.name}", seconds5, action, blocks}]}}`)
  if (plan.sizes.length > 1 && !pairOf(board, boards)) out.push(isWide(board) ? "it is drawn for a computer only: draw the same screen at 390 (same screen= key, name «.. · телефон»), rethought for a hand, not squeezed" : "it is drawn for a phone only: draw the same screen at 1200-1440 (same screen= key)") // i18n-ignore: agent-facing text
  const k = board.header.qa?.critic
  const rounds = k?.rounds ?? 0
  if (!k) out.push("no customer has looked at it: critic {board}")
  else if (rounds < CRITIC_ROUNDS) {
    if (k.rev !== rev) out.push("it changed after the last critic: critic {board} again")
    else if (k.majors > 2) out.push(`the critic still sees ${k.majors} major problems: ${k.summary.slice(0, 300)}`)
  }
  return out
}
