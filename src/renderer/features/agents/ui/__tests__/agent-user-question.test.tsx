// @vitest-environment jsdom
import React, { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AgentUserQuestion } from "../agent-user-question"

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const pending = {
  subChatId: "sub",
  parentChatId: "chat",
  toolUseId: "toolu_ask",
  questions: [
    {
      question: "Сколько статей загрузить?",
      header: "Объём",
      multiSelect: false,
      options: [
        { label: "Пилот", description: "Первые две страницы каждой темы" },
        { label: "Всё", description: "До 40 000 решений" },
      ],
    },
  ],
}

let root: Root | null = null
afterEach(async () => {
  await act(async () => root?.unmount())
  root = null
  document.body.innerHTML = ""
})

async function render(expired?: boolean) {
  root = createRoot(document.body.appendChild(document.createElement("div")))
  await act(async () =>
    root!.render(<AgentUserQuestion pendingQuestions={pending as any} onAnswer={vi.fn()} onSkip={vi.fn()} expired={expired} />),
  )
}

describe("AgentUserQuestion", () => {
  it("shows the question card while the agent waits", async () => {
    await render()
    expect(document.body.textContent).toContain("Сколько статей загрузить?")
    expect(document.body.textContent).not.toContain("Время ответа истекло")
  })

  it("says clearly that the time to answer ran out, and keeps the question answerable", async () => {
    await render(true)
    const notice = document.querySelector('[role="status"]')
    expect(notice?.textContent).toContain("Время ответа истекло")
    expect(document.body.textContent).toContain("Сколько статей загрузить?")
    expect(document.body.textContent).toContain("Пилот")
  })

  it("takes the owner's own answer on every question, instead of an option on a single-select one", async () => {
    const onAnswer = vi.fn()
    const two = { ...pending, questions: [...pending.questions, { question: "Кто наполняет?", header: "Контент", multiSelect: false, options: [{ label: "Редакция" }] }] }
    root = createRoot(document.body.appendChild(document.createElement("div")))
    await act(async () => root!.render(<AgentUserQuestion pendingQuestions={two as any} onAnswer={onAnswer} onSkip={vi.fn()} />))
    const input = () => document.querySelector("input")!
    const type = (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input(), value)
      input().dispatchEvent(new Event("input", { bubbles: true }))
    })
    const enter = () => act(async () => { input().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })) })
    await type("Сто решений")
    await enter()
    expect(document.body.textContent).toContain("Кто наполняет?")
    expect(input().value).toBe("")
    await type("Я сам")
    await enter()
    expect(onAnswer).toHaveBeenCalledWith({ "Сколько статей загрузить?": "Other: Сто решений", "Кто наполняет?": "Other: Я сам" })
  })
})
