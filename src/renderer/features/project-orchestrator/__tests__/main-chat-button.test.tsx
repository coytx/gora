import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { MainChatButton } from "../main-chat-button"
import { TaskStatusDot, taskSnakeKind } from "../task-status"

describe("MainChatButton", () => {
  it("is one icon button that names itself only as tooltip and label", () => {
    const html = renderToStaticMarkup(<MainChatButton onClick={() => undefined} />)
    expect(html).toContain("<svg")
    expect(html).toMatch(/title="[^"]+"/)
    expect(html).toMatch(/aria-label="[^"]+"/)
    expect(html.replace(/<[^>]*>/g, "")).toBe("")
  })
})

describe("task strip snake", () => {
  it("draws the working snake for a running task and the question snake for the owner", () => {
    expect(renderToStaticMarkup(<TaskStatusDot snake status="running" />)).toContain("data-snake-anim=\"working\"")
    expect(renderToStaticMarkup(<TaskStatusDot snake status="needs_input" waitingFor="owner" />)).toContain("data-snake-anim=\"question\"")
    expect(taskSnakeKind("needs_input", false, true, false)).toBe("handoff")
    expect(taskSnakeKind("failed", false, false, false)).toBe("error")
  })
  it("lists keep the colour dot unless the task runs", () => {
    expect(renderToStaticMarkup(<TaskStatusDot snake="running" status="needs_input" />)).not.toContain("data-snake-anim")
    expect(renderToStaticMarkup(<TaskStatusDot snake="running" status="running" />)).toContain("data-snake-anim=\"working\"")
  })
})
