import React from "react"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { SnakeAnim, SnakeMark, SnakeTile } from "./snake"
import { SNAKE_LOOP } from "./snake-anim-meta.generated"

const read = (name: string) => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8")
const KINDS = ["idle", "working", "question", "done", "handoff", "undo", "error"] as const

describe("animated snake", () => {
  it("draws every state at both sizes from a sprite strip at a whole-number scale, with no background colour", () => {
    for (const size of [16, 48] as const) {
      for (const kind of KINDS) {
        const html = renderToStaticMarkup(<SnakeAnim kind={kind} size={size} scale={2} />)
        expect(html).toContain(`data-kind="${kind}"`)
        expect(html).toContain(`data-size="${size}"`)
        expect(html).toContain(`--snake-w:${size * 2}px`)
        expect(html).toContain('data-motion="on"')
        expect(html).not.toContain("background-color")
        expect(SNAKE_LOOP[`${size}-${kind}`]).toBeDefined()
      }
    }
    expect(renderToStaticMarkup(<SnakeAnim kind="idle" still />)).toContain('data-motion="off"')
    expect(renderToStaticMarkup(<SnakeAnim on="blue" />)).toContain('data-on="blue"')
  })

  it("keeps the strip crisp, steps frames, honours reduced motion and picks the strip by theme", () => {
    const css = read("./snake-anim.css")
    const gen = read("./snake-anim.generated.css")
    expect(css).toContain("image-rendering: pixelated")
    expect(css).toContain("prefers-reduced-motion: reduce")
    expect(css).toMatch(/\[data-motion\]\[data-size\]\[data-kind\][^}]*animation: none !important/)
    expect(css).toMatch(/\.dark \.snake-anim/)
    expect(css).toContain('data-on="blue"')
    expect(gen).toContain("step-end infinite")
    expect(gen).toContain("@keyframes snake-48-working")
    expect(gen + css).not.toMatch(/gradient|glow|blur\(/)
  })

  it("holds the idle base frame for about ten seconds", () => {
    expect(SNAKE_LOOP["16-idle"]![1]).toBeGreaterThanOrEqual(10000)
    expect(SNAKE_LOOP["48-idle"]![1]).toBeGreaterThanOrEqual(10000)
    expect(SNAKE_LOOP["16-working"]![0]).toBe(4)
    expect(SNAKE_LOOP["48-working"]![0]).toBe(8)
  })

  it("draws the coil symbol as the hand-pixelled mark at 16 px and the vector above, and the tile likewise", () => {
    expect(renderToStaticMarkup(<SnakeMark size={16} />)).toContain('data-snake="mark-16"')
    expect(renderToStaticMarkup(<SnakeMark size={16} />)).toContain("image-rendering:pixelated")
    expect(renderToStaticMarkup(<SnakeMark size={32} />)).toContain('data-snake="mark"')
    expect(renderToStaticMarkup(<SnakeTile size={16} />)).toContain('data-snake="tile-16"')
    const tile = renderToStaticMarkup(<SnakeTile size={32} />)
    expect(tile).toContain('data-snake="tile"')
    expect(tile).toContain("<img")
    expect(tile).not.toContain("image-rendering")
  })

  it("animates the Hub header snake from one streaming boolean, never from the message list", () => {
    const src = read("../../features/dashboard/hub-snake.tsx")
    expect(src).toContain("loadingSubChatsAtom")
    expect(src).toContain('"working"')
    expect(src).toContain("size={16}")
    expect(read("../../features/dashboard/hub-chat-view.tsx")).toContain("<HubSnake chatId={chatId} />")
  })
})
