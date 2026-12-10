import { useState, type CSSProperties } from "react"
import { cn } from "../../lib/utils"
import { SNAKE_LOOP } from "./snake-anim-meta.generated"
import "./snake-anim.generated.css"
import "./snake-anim.css"

/**
 * Gora, the snake. Two faces: the static coil symbol (`SnakeMark`, `SnakeTile`: the disc is the snake, the head leaves the top band)
 * and the flat pixel snake that acts in chats (`SnakeAnim`). Pixel art is drawn only at whole multiples of its native size with
 * `image-rendering: pixelated`; the vector symbol is drawn crisply at any size, and at 16 px it is the hand-pixelled bitmap.
 */
const files = import.meta.glob("../../assets/snake/**/*.{png,svg}", { eager: true, query: "?url", import: "default" }) as Record<string, string>
const url = (path: string): string => files[`../../assets/snake/${path}`] ?? ""

const PIXELATED: CSSProperties = { imageRendering: "pixelated" }

/** The coil symbol in `currentColor` (or `fill`), as a mask so it follows the theme. Under 24 px it is the hand-pixelled 16 px mark. */
export function SnakeMark({ size = 16, fill = "currentColor", className, style }: { size?: number; fill?: string; className?: string; style?: CSSProperties }) {
  const pixel = size < 24
  const mask = `url("${url(pixel ? "mark-16.png" : "mark.svg")}")`
  return (
    <span
      role="img"
      aria-label="Gora"
      data-snake={pixel ? "mark-16" : "mark"}
      className={cn("inline-block shrink-0", className)}
      style={{
        width: size, height: size, backgroundColor: fill,
        WebkitMaskImage: mask, maskImage: mask, WebkitMaskRepeat: "no-repeat", maskRepeat: "no-repeat",
        WebkitMaskPosition: "center", maskPosition: "center", WebkitMaskSize: "100% 100%", maskSize: "100% 100%",
        ...(pixel ? PIXELATED : null), ...style,
      }}
    />
  )
}

/** The app-icon tile: black rounded tile, white coil. 16 px is the hand-pixelled tile; everything else is the vector. */
export function SnakeTile({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <img
      src={url(size <= 16 ? "tile-16.png" : "tile.svg")}
      alt=""
      aria-hidden="true"
      draggable={false}
      width={size}
      height={size}
      data-snake={size <= 16 ? "tile-16" : "tile"}
      className={cn("inline-block shrink-0 select-none", className)}
      style={{ width: size, height: size, ...(size <= 16 ? PIXELATED : null) }}
    />
  )
}

/** The main agent's avatar in places that take an icon component (chat lists, headers, the agent menu). */
export function GoraAvatar({ className, size }: { className?: string; size?: number | string }) {
  return <SnakeTile size={typeof size === "number" ? size : 16} className={className} />
}
GoraAvatar.displayName = "GoraAvatar"

export type SnakeKind = "idle" | "working" | "question" | "done" | "handoff" | "undo" | "error"
export type SnakeSize = 16 | 48

/**
 * The animated pixel snake, drawn from a sprite strip by CSS keyframes alone (no JS timers, no re-renders). One colour: black on light,
 * white on dark (the `.dark` theme class) and white on blue (`on="blue"`). `idle` holds its base frame about 10 s, each instance starting
 * at a random point of the loop. `still` or prefers-reduced-motion shows the base frame. Whole-number scales only.
 */
export function SnakeAnim({ kind = "idle", size = 16, scale = 1, on, still, className }: { kind?: SnakeKind; size?: SnakeSize; scale?: 1 | 2 | 3; on?: "blue"; still?: boolean; className?: string }) {
  const loop = SNAKE_LOOP[`${size}-${kind}`]?.[1] ?? 1000
  const [delay] = useState(() => (kind === "idle" ? -Math.floor(Math.random() * loop) : 0))
  const style = {
    "--snake-scale": scale,
    "--snake-w": `${size * scale}px`,
    "--snake-delay": `${kind === "idle" ? delay : 0}ms`,
    "--snake-light": `url("${url(`anim/snake${size}_${kind}_light.png`)}")`,
    "--snake-dark": `url("${url(`anim/snake${size}_${kind}_dark.png`)}")`,
    "--snake-blue": `url("${url(`anim/snake${size}_${kind}_blue.png`)}")`,
  } as CSSProperties
  return (
    <span
      aria-hidden="true"
      className={cn("snake-anim select-none", className)}
      data-snake-anim={kind}
      data-kind={kind}
      data-size={size}
      data-on={on}
      data-motion={still ? "off" : "on"}
      style={style}
    />
  )
}
