import { describe, expect, it } from "vitest"
import type { BackgroundItem } from "../../../background-tasks/model"
import { SUBAGENT_CARD_KEEP_MS, SUBAGENT_FINISHED_CARDS, subagentBoardCards } from "../subagent-cards"
import { buildLanes, SUBAGENT_LANE } from "../group-by-project"
import { sameCard } from "../stable-cards"

const NOW = 10 * SUBAGENT_CARD_KEEP_MS
const item = (over: Partial<BackgroundItem>): BackgroundItem => ({
  id: "run:r1", kind: "run", title: "Найти баг", provider: "codex", model: null, effort: null, status: "running", reason: null,
  createdAt: NOW - 5000, startedAt: NOW - 5000, finishedAt: null, currentTool: null, command: null, output: null, children: [], stop: null, openChatId: null, task: null, ...over,
})
const make = (running: BackgroundItem[], finished: BackgroundItem[]) => subagentBoardCards({ running, finished }, { hubChatId: "hub", laneName: "Суб-агенты", now: NOW })

describe("sub-agent cards of the task board", () => {
  it("puts a running sub-agent in «В работе» and a finished one in «Готово», marked as sub-agents of the Hub chat", () => {
    const cards = make([item({})], [item({ id: "workflow:a1", status: "done", finishedAt: NOW - 1000, title: "synthesis", provider: "claude-code" })])
    expect(cards.map((card) => [card.id, card.status])).toEqual([["subagent:run:r1", "in-progress"], ["subagent:workflow:a1", "done"]])
    expect(cards[0]).toMatchObject({ chatId: "hub", project: null, isPinned: false, lane: SUBAGENT_LANE, subagent: { itemId: "run:r1", title: "Найти баг" } })
    expect(cards[0]!.subagent!.engine).toMatch(/Codex/)
  })

  it("a failed or stopped sub-agent is done on the board; one waiting for an answer needs input", () => {
    const cards = make([item({ status: "needs_input" })], [item({ id: "run:f", status: "failed", finishedAt: NOW - 1 }), item({ id: "run:s", status: "stopped", finishedAt: NOW - 2 })])
    expect(cards.map((card) => card.status)).toEqual(["needs-input", "done", "done"])
    expect(cards.map((card) => card.subagent!.status)).toEqual(["needs_input", "failed", "stopped"])
  })

  it("drops finished sub-agents older than a day and caps the finished ones, never the running", () => {
    const old = item({ id: "run:old", status: "done", finishedAt: NOW - SUBAGENT_CARD_KEEP_MS - 1 })
    const many = Array.from({ length: SUBAGENT_FINISHED_CARDS + 5 }, (_, index) => item({ id: `run:d${index}`, status: "done", finishedAt: NOW - index - 1 }))
    const cards = make([item({}), item({ id: "run:r2" })], [old, ...many])
    expect(cards.filter((card) => card.status === "in-progress")).toHaveLength(2)
    expect(cards.filter((card) => card.status === "done")).toHaveLength(SUBAGENT_FINISHED_CARDS)
    expect(cards.some((card) => card.id === "subagent:run:old")).toBe(false)
  })

  it("lays out in their own swimlane, apart from the project and «Без проекта» lanes", () => {
    const cards = make([item({})], [])
    const lanes = buildLanes([...cards, { id: "chat", status: "done" as const, project: { id: "p1" }, projectName: "P", updatedAt: null, createdAt: new Date(0) }])
    expect(lanes.map((lane) => lane.key).sort()).toEqual([SUBAGENT_LANE, "p1"])
  })

  it("by status, sub-agents collapse into one summary card per column that sinks below the chats", () => {
    const many = Array.from({ length: 13 }, (_, index) => item({ id: `run:r${index}` }))
    const cards = subagentBoardCards({ running: many, finished: [item({ id: "run:d", status: "done", finishedAt: NOW - 1 })] }, { hubChatId: "hub", laneName: "Суб-агенты", now: NOW, grouping: "status", summaryName: (count) => `Суб-агенты · ${count}` })
    expect(cards.map((card) => [card.status, card.name, card.subagent!.count])).toEqual([["in-progress", "Суб-агенты · 13", 13], ["done", "Суб-агенты · 1", 1]])
    expect(cards[0]!.updatedAt!.getTime()).toBe(0)
  })

  it("pins the sub-agent lane after the project lanes and «Без проекта»", () => {
    const lanes = buildLanes([
      ...make([item({})], []),
      { id: "a", status: "done" as const, project: null, projectName: null, updatedAt: null, createdAt: new Date(0) },
      { id: "b", status: "done" as const, project: { id: "p1" }, projectName: "P", updatedAt: null, createdAt: new Date(0) },
    ])
    expect(lanes.map((lane) => lane.key)).toEqual(["p1", "__no-project__", SUBAGENT_LANE])
  })

  it("a card re-renders when its status or engine changes, not otherwise", () => {
    const [a] = make([item({})], [])
    const [b] = make([item({})], [])
    expect(sameCard(a!, b!)).toBe(true)
    expect(sameCard(a!, make([item({ provider: "kimi" })], [])[0]!)).toBe(false)
    expect(sameCard(a!, make([], [item({ status: "done", finishedAt: NOW })])[0]!)).toBe(false)
  })
})
