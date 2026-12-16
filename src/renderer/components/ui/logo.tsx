import * as React from "react"
import { cn } from "../../lib/utils"
import markPixel from "../../assets/snake/mark-16.png"
import markVector from "../../assets/snake/mark.svg"

interface LogoProps {
  className?: string
  /** Color of the mark. Defaults to currentColor so it adapts to the theme. */
  fill?: string
  style?: React.CSSProperties
  /** 1 (default): the hand-pixelled 16px mark, for a 16px box. 2 or 3: the vector coil, for boxes of 24px and more. */
  scale?: 1 | 2 | 3
}

/**
 * The Gora coil (the disc is the snake) as a flat silhouette. Rendered as a CSS mask so the mark takes on `fill`
 * (or currentColor): theme-adaptive, and white-on-coloured-background where the app needs it.
 */
export function Logo({ fill = "currentColor", className, style, scale = 1 }: LogoProps) {
  const logoUrl = scale === 1 ? markPixel : markVector
  return (
    <span
      role="img"
      aria-label="Gora"
      className={cn("inline-block w-full h-full", className)}
      style={{
        backgroundColor: fill,
        WebkitMaskImage: `url("${logoUrl}")`,
        maskImage: `url("${logoUrl}")`,
        WebkitMaskRepeat: "no-repeat",
        maskRepeat: "no-repeat",
        WebkitMaskPosition: "center",
        maskPosition: "center",
        WebkitMaskSize: "contain",
        maskSize: "contain",
        ...(scale === 1 ? { imageRendering: "pixelated" as const } : null),
        ...style,
      }}
    />
  )
}
