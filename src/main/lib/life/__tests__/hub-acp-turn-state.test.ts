/**
 * What a running ACP agent session has been told of the Hub context
 * (hub-acp-turn-state.ts): the personality, phone rules, digest and recall
 * reach a non-fresh session through the turn prompt, once per change.
 */
import Database from "better-sqlite3"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { migrateDatabase, REPO_MIGRATIONS_DIR } from "../../db/migrate"
import { deviceContextSchema } from "../../../../shared/device-context"
import {
  ACP_RECALL_TURN_MAX_CHARS,
  clearAcpTurnState,
  formatRecallBlock,
  modeFingerprint,
  planAcpHubTurn,
  readAcpTurnState,
  unconfirmedTurnState,
  writeAcpTurnState,
  type AcpHubContext,
  type AcpHubTurnState,
} from "../hub-acp-turn-state"
import { DEFAULT_CHAT_MODE_ID } from "../chat-modes"
import { buildHubSystemPrompt } from "../hub-prompt"

let sqlite: Database.Database
beforeEach(() => {
  sqlite = new Database(":memory:")
  migrateDatabase(sqlite, REPO_MIGRATIONS_DIR)
})
afterEach(() => sqlite.close())

const ARSEN_PROMPT = "Ты — Арсен Маркарян.\nГовори коротко, по делу.\nНикаких оправданий."
const arsen = { id: "mode-arsen", name: "Arsen Markaryan", systemPrompt: ARSEN_PROMPT }
const base = { id: DEFAULT_CHAT_MODE_ID, name: "Основной", systemPrompt: "" }
const digest = { habitsDue: [{ name: "Зарядка" }], diaryStreak: 3, followUpsDue: [] }
const hubWith = (mode: AcpHubContext["mode"], extra: Partial<AcpHubContext> = {}): AcpHubContext => ({ mode, digest, evoBlock: "", graphHints: "", ...extra })
const phone = deviceContextSchema.parse({ platform: "android", timeZone: "Europe/Moscow", localTime: "2026-11-04T10:00:00+03:00" })

/** One turn: plan, then (as the adapter does after a successful save) remember. */
function turn(subChatId: string, hub: AcpHubContext, sessionId: string, fresh: boolean | undefined, deviceContext?: typeof phone) {
  const plan = planAcpHubTurn({ hub, sessionId, fresh, deviceContext, prior: readAcpTurnState(subChatId, sqlite) })
  writeAcpTurnState(subChatId, plan.next, sqlite)
  return plan.block
}

describe("modeFingerprint", () => {
  it("is stable and changes when the prompt or the name is edited", () => {
    const a = modeFingerprint(arsen)
    expect(modeFingerprint({ ...arsen }).hash).toBe(a.hash)
    expect(modeFingerprint({ ...arsen, systemPrompt: `${ARSEN_PROMPT}\nЕщё строка.` }).hash).not.toBe(a.hash)
    expect(modeFingerprint({ ...arsen, name: "Arsen M." }).hash).not.toBe(a.hash)
    expect(a).toMatchObject({ modeId: "mode-arsen", modeName: "Arsen Markaryan" })
  })

  it("ignores the default mode's stored prompt, as the system prompt does", () => {
    expect(modeFingerprint({ ...base, systemPrompt: "что угодно" }).hash).toBe(modeFingerprint(base).hash)
    expect(modeFingerprint(null).hash).toBe(modeFingerprint(base).hash)
  })
})

describe("planAcpHubTurn", () => {
  it("a fresh session gets nothing extra (the system prompt has it all) and is recorded", () => {
    expect(turn("s1", hubWith(arsen), "sess-1", true)).toBeNull()
    expect(readAcpTurnState("s1", sqlite)).toMatchObject({ sessionId: "sess-1", modeId: "mode-arsen", modeName: "Arsen Markaryan" })
  })

  it("the same session with the same personality gets no block", () => {
    turn("s1", hubWith(arsen), "sess-1", true)
    expect(turn("s1", hubWith(arsen), "sess-1", false)).toBeNull()
  })

  it("switching to a personality mid-session sends its name and full instructions", () => {
    turn("s1", hubWith(base), "sess-1", true)
    const block = turn("s1", hubWith(arsen), "sess-1", false)!
    expect(block).toContain('## Active chat mode: "Arsen Markaryan"')
    expect(block).toContain(`### Mode instructions\n${ARSEN_PROMPT}`)
    expect(block).toContain("replaces any earlier chat mode or character")
    expect(block).toContain("[Личность чата — действует с этого сообщения]")
    expect(block).not.toContain("Today digest")
    // Told once: the next turn is quiet again.
    expect(turn("s1", hubWith(arsen), "sess-1", false)).toBeNull()
  })

  it("switching back to «Основной» says to drop the previous character by name", () => {
    turn("s1", hubWith(arsen), "sess-1", true)
    const block = turn("s1", hubWith(base), "sess-1", false)!
    expect(block).toContain("## Active chat mode: default Gora («Основной»)")
    expect(block).toContain('Drop any earlier chat mode or character ("Arsen Markaryan")')
    expect(block).not.toContain(ARSEN_PROMPT)
  })

  it("an edited personality prompt is sent again", () => {
    turn("s1", hubWith(arsen), "sess-1", true)
    const edited = { ...arsen, systemPrompt: `${ARSEN_PROMPT}\nОтвечай на «ты».` }
    expect(turn("s1", hubWith(edited), "sess-1", false)).toContain("Отвечай на «ты».")
  })

  it("a session with no record (chats from before) gets the personality and the context once", () => {
    const block = turn("old", hubWith(base), "sess-old", false)!
    expect(block).toContain("default Gora («Основной»)")
    expect(block).toContain("## Today digest (обновлено)")
    expect(block).toContain('"Зарядка"')
    expect(turn("old", hubWith(base), "sess-old", false)).toBeNull()
  })

  it("another session id (engine switch, new agent session) is told again", () => {
    turn("s1", hubWith(arsen), "sess-1", true)
    expect(turn("s1", hubWith(arsen), "sess-2", false)).toContain('"Arsen Markaryan"')
  })

  it("an unreadable fresh flag counts as not fresh", () => {
    expect(turn("s1", hubWith(arsen), "sess-1", undefined)).toContain('"Arsen Markaryan"')
    expect(turn("s1", hubWith(arsen), "sess-1", undefined)).toBeNull()
  })

  it("phone rules go once per session, not on desktop turns, and again when they change", () => {
    turn("s1", hubWith(base), "sess-1", true)
    const first = turn("s1", hubWith(base), "sess-1", false, phone)!
    expect(first).toContain("## Телефон пользователя")
    expect(first).toContain("device_action")
    expect(turn("s1", hubWith(base), "sess-1", false)).toBeNull()
    expect(turn("s1", hubWith(base), "sess-1", false, phone)).toBeNull()
    const located = deviceContextSchema.parse({ ...phone, location: { lat: 55.75, lon: 37.62 } })
    expect(turn("s1", hubWith(base), "sess-1", false, located)).toContain("по координатам")
  })

  it("a session started on the phone already has the phone rules", () => {
    turn("s1", hubWith(base), "sess-1", true, phone)
    expect(turn("s1", hubWith(base), "sess-1", false, phone)).toBeNull()
  })

  it("the digest is sent only when it changed", () => {
    turn("s1", hubWith(base), "sess-1", true)
    expect(turn("s1", hubWith(base), "sess-1", false)).toBeNull()
    const block = turn("s1", hubWith(base, { digest: { ...digest, diaryStreak: 4 } }), "sess-1", false)!
    expect(block).toContain('"diaryStreak": 4')
    expect(block).not.toContain("Active chat mode")
  })

  it("memory recall for this question is sent when new, capped", () => {
    turn("s1", hubWith(base), "sess-1", true)
    const evoBlock = ["## Relevant memory", "", "### Memory graph", ...Array.from({ length: 80 }, (_, i) => `- (fact) Факт номер ${i} про что-то важное`)].join("\n")
    const block = turn("s1", hubWith(base, { evoBlock, graphHints: "- [fact] Москва" }), "sess-1", false)!
    expect(block).toContain("## Relevant memory")
    expect(block).toContain("Факт номер 0 ")
    expect(block).not.toContain("Факт номер 79")
    expect(block.length).toBeLessThan(ACP_RECALL_TURN_MAX_CHARS + 50)
    // The same recall again: nothing new.
    expect(turn("s1", hubWith(base, { evoBlock, graphHints: "- [fact] Москва" }), "sess-1", false)).toBeNull()
  })

  it("a new question's recall sends only the items the session has not seen, under their headings", () => {
    const evo = (items: string[]) => ["## Relevant memory", "", "### Past experiences", ...items].join("\n")
    const first = [`- [success] Купить билеты — через сайт`, `  context: поезд в Казань`, `- [failure] Позвонить врачу`]
    turn("s1", hubWith(base, { evoBlock: evo(first), graphHints: "- [person] Аня" }), "sess-1", true)
    // The fresh session got these in its system prompt: a later turn with the same items adds nothing.
    expect(turn("s1", hubWith(base, { evoBlock: evo([first[2], first[0], first[1]]), graphHints: "- [person] Аня" }), "sess-1", false)).toBeNull()
    const block = turn("s1", hubWith(base, { evoBlock: evo([...first, "- [success] Новая задача"]), graphHints: "- [person] Аня\n- [place] Казань" }), "sess-1", false)!
    expect(block).toBe("## Relevant memory\n### Past experiences\n- [success] Новая задача\n\n## Graph hints\n- [place] Казань")
    expect(block).not.toContain("Купить билеты")
    expect(block).not.toContain("Аня")
  })

  it("over many turns the recall a session gets stays small", () => {
    turn("s1", hubWith(base), "sess-1", true)
    let total = 0
    for (let t = 0; t < 30; t++) {
      // Each question finds 6 items, 5 of them seen before.
      const items = Array.from({ length: 6 }, (_, i) => `- (fact) Факт ${t + i} про что-то важное и длинное, чтобы было похоже на правду`)
      total += (turn("s1", hubWith(base, { evoBlock: ["## Relevant memory", "### Memory graph", ...items].join("\n") }), "sess-1", false) ?? "").length
    }
    // Without dedup: 30 turns × ~500 characters. With it: the first block, then one new line per turn.
    expect(total).toBeLessThan(600 + 29 * 130)
    expect(readAcpTurnState("s1", sqlite)!.recallSeen!.length).toBeLessThanOrEqual(200)
  })

  it("formatRecallBlock keeps the system prompt's shape and cuts at a line", () => {
    expect(formatRecallBlock("## Relevant memory\n- a", "- [fact] b")).toBe("## Relevant memory\n- a\n\n## Graph hints\n- [fact] b")
    expect(formatRecallBlock("", "")).toBe("")
    const cut = formatRecallBlock(`## Relevant memory\n${"- строка\n".repeat(50)}`, "", 60)
    expect(cut.endsWith("\n…")).toBe(true)
    expect(cut.split("\n").slice(0, -1).every((line) => line === "## Relevant memory" || line === "- строка")).toBe(true)
  })
})

describe("stored record", () => {
  it("malformed or foreign values read as absent", () => {
    sqlite.prepare("INSERT INTO hub_runtime (key, value) VALUES (?, ?)").run("hub_acp_turn:bad", "{not json")
    expect(readAcpTurnState("bad", sqlite)).toBeNull()
    sqlite.prepare("INSERT INTO hub_runtime (key, value) VALUES (?, ?)").run("hub_acp_turn:odd", JSON.stringify({ modeId: 3 }))
    expect(readAcpTurnState("odd", sqlite)).toBeNull()
    expect(readAcpTurnState("missing", sqlite)).toBeNull()
  })

  it("survives a reload of the module (server restart) and is cleared on request", async () => {
    turn("s1", hubWith(arsen), "sess-1", true)
    vi.resetModules()
    const reloaded = await import("../hub-acp-turn-state")
    const prior = reloaded.readAcpTurnState("s1", sqlite) as AcpHubTurnState
    expect(prior.sessionId).toBe("sess-1")
    // Resumed session after the restart (loadSession: not fresh): nothing repeated.
    expect(reloaded.planAcpHubTurn({ hub: hubWith(arsen), sessionId: "sess-1", fresh: false, prior }).block).toBeNull()
    clearAcpTurnState("s1", sqlite)
    expect(readAcpTurnState("s1", sqlite)).toBeNull()
  })
})

describe("a Claude session: the system prompt never carries these parts", () => {
  const LOCK = "## Телефон заблокирован\nТолько простое."
  const RECALL = "## Relevant memory\n\n### Past experiences\n- [success] старый вопрос — старый ответ\n\n### Memory graph\n- (fact) Любит чай"
  type Turn = { sessionId?: string; fresh?: boolean; phone?: typeof phone; locked?: boolean }
  const plan = (hub: AcpHubContext, o: Turn = {}) => planAcpHubTurn({
    hub, sessionId: o.fresh ? undefined : o.sessionId ?? "c1", fresh: o.fresh ?? false, deviceContext: o.phone,
    prior: readAcpTurnState("h", sqlite), inMessage: true, lockedRules: o.locked ? LOCK : null,
  })
  const say = (hub: AcpHubContext, o: Turn = {}) => {
    const made = plan(hub, o)
    writeAcpTurnState("h", { ...made.next, sessionId: o.sessionId ?? "c1" }, sqlite)
    return made.block
  }

  it("the stable system prompt has no digest, recall, personality or phone rules", () => {
    const prompt = buildHubSystemPrompt({ mode: arsen, digest, evoBlock: RECALL, graphHints: "- [fact] Любит чай", deviceContext: phone, partsInTurn: true })
    expect(prompt).not.toContain("## Today digest")
    expect(prompt).not.toContain("Зарядка")
    expect(prompt).not.toContain("Любит чай")
    expect(prompt).not.toContain("Арсен")
    expect(prompt).not.toContain("## Телефон пользователя")
    expect(prompt).toContain("## Current context")
  })

  it("a fresh session gets everything: the recall uncut, no word about an earlier personality", () => {
    const long = `${RECALL}\n${Array.from({ length: 60 }, (_, i) => `- (fact) факт номер ${i} ${"x".repeat(40)}`).join("\n")}`
    const block = say(hubWith(base, { evoBlock: long, graphHints: "- [fact] Любит чай" }), { fresh: true, phone })!
    expect(block).toContain("## Today digest\n```json")
    expect(block).not.toContain("обновлено")
    expect(block).toContain("## Телефон пользователя")
    expect(block).toContain("факт номер 59")
    expect(block).toContain("## Graph hints")
    expect(block).not.toContain("Active chat mode")
  })

  it("a fresh session in a personality gets its instructions", () => {
    expect(say(hubWith(arsen), { fresh: true })).toContain(ARSEN_PROMPT)
  })

  it("later turns: nothing when nothing changed, else only what changed", () => {
    say(hubWith(base, { evoBlock: RECALL }), { fresh: true })
    expect(say(hubWith(base, { evoBlock: RECALL }))).toBeNull()
    const block = say(hubWith(base, { evoBlock: `${RECALL}\n- (fact) Кота зовут Бублик` }))!
    expect(block).toContain("Кота зовут Бублик")
    expect(block).not.toContain("Любит чай")
    expect(block).not.toContain("Today digest")
  })

  it("a new fact is not crowded out by the records of earlier turns", () => {
    say(hubWith(base), { fresh: true })
    const experiences = Array.from({ length: 8 }, (_, i) => `- [success] вопрос ${i} — ${"y".repeat(200)}`).join("\n")
    const memories = Array.from({ length: 6 }, (_, i) => `- (memory) обмен ${i}: ${"z".repeat(200)}`).join("\n")
    const block = say(hubWith(base, { evoBlock: `## Relevant memory\n\n### Past experiences\n${experiences}\n\n### Memory graph\n${memories}\n- (fact) Кота зовут Бублик` }))!
    expect(block).toContain("Кота зовут Бублик")
    expect(block.length).toBeLessThan(900)
  })

  it("a lock-screen turn carries its rules and no memory; the next unlocked turn says it is over", () => {
    say(hubWith(base, { evoBlock: RECALL }), { fresh: true, phone })
    const locked = deviceContextSchema.parse({ ...phone, locked: true })
    const quiet: AcpHubContext = { mode: base, digest: { habitsDue: [], diaryStreak: 0, followUpsDue: [] }, evoBlock: "", graphHints: "" }
    const first = say(quiet, { phone: locked, locked: true })!
    expect(first).toContain(LOCK)
    expect(first).not.toContain("Today digest")
    expect(say(quiet, { phone: locked, locked: true })).toContain(LOCK)
    const after = say(hubWith(base, { evoBlock: RECALL }), { phone })!
    expect(after).toContain("Телефон разблокирован")
    expect(after).toContain("device_action")
    expect(after).not.toContain("Today digest")
    expect(say(hubWith(base, { evoBlock: RECALL }), { phone })).toBeNull()
  })

  it("a session a lock-screen turn started gets digest and memory with the first unlocked turn", () => {
    say(hubWith(base), { fresh: true, locked: true })
    const block = say(hubWith(base, { evoBlock: RECALL }))!
    expect(block).toContain("Today digest")
    expect(block).toContain("Любит чай")
    expect(block).toContain("старый вопрос")
  })

  it("a turn the model did not answer sends its changes again, also when the value went back", () => {
    say(hubWith(base, { evoBlock: RECALL }), { fresh: true })
    const prior = readAcpTurnState("h", sqlite)!
    const failed = plan(hubWith(arsen, { evoBlock: `${RECALL}\n- (fact) Кота зовут Бублик` }))
    writeAcpTurnState("h", unconfirmedTurnState(prior, failed.next), sqlite)
    const again = plan(hubWith(arsen, { evoBlock: `${RECALL}\n- (fact) Кота зовут Бублик` })).block!
    expect(again).toContain(ARSEN_PROMPT)
    expect(again).toContain("Кота зовут Бублик")
    expect(again).not.toContain("Today digest")
    // Back to the old personality before the retry: the session may have read the other one.
    expect(plan(hubWith(base, { evoBlock: RECALL })).block).toContain("default Gora")
  })
})
