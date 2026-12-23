import React, { useEffect, useMemo, useRef, useState } from "react"
import { cn } from "../../lib/utils"

interface TextShimmerProps {
  children: React.ReactNode
  as?: React.ElementType
  className?: string
  duration?: number
  spread?: number
  delay?: number
}

/**
 * The sweep is a CSS keyframe animation (`gora-text-shimmer` in globals.css), not a JS-driven motion value. For a text
 * label it is made of transforms only (see `.gora-shimmer` there): the compositor moves it and the window is not redrawn.
 * A label made of other elements keeps the painted sweep. The loop is paused while the label is off screen.
 */
function TextShimmerComponent({
  children,
  as: Component = "p",
  className,
  duration = 2,
  spread = 2,
  delay = 0,
}: TextShimmerProps) {
  const [shouldAnimate, setShouldAnimate] = useState(delay === 0)
  const ref = useRef<HTMLElement | null>(null)
  const text = typeof children === "string" || typeof children === "number" ? String(children) : null

  useEffect(() => {
    if (delay > 0) {
      const timer = setTimeout(() => {
        setShouldAnimate(true)
      }, delay * 1000)
      return () => clearTimeout(timer)
    }
  }, [delay])

  // Off screen (scrolled away, hidden pane) the sweep is paused, so it costs nothing.
  useEffect(() => {
    const el = ref.current
    if (!el || typeof IntersectionObserver === "undefined") return
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1]
      if (!entry) return
      el.style.animationPlayState = entry.isIntersecting ? "running" : "paused"
      el.toggleAttribute("data-paused", !entry.isIntersecting)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  // Calculate spread based on text content if it's a string, otherwise use a default
  const dynamicSpread = useMemo(() => {
    if (text !== null) {
      return text.length * spread
    }
    // For JSX elements, use a reasonable default spread
    return 50 * spread
  }, [text, spread])

  if (text !== null) {
    return React.createElement(
      Component,
      {
        ref,
        "data-shimmer": shouldAnimate ? "on" : "off",
        className: cn(
          "gora-shimmer inline-block",
          // the text sits in the muted role and the sweep passes in the primary one; both follow the theme
          "[--base-color:hsl(var(--muted-foreground))] [--base-gradient-color:hsl(var(--foreground))]",
          className,
        ),
        style: { "--spread": `${dynamicSpread}px`, "--shimmer-duration": `${duration}s` } as React.CSSProperties,
      },
      text,
      React.createElement("span", {
        "aria-hidden": true,
        className: "gora-shimmer-band",
        "data-text": text,
        style: { animation: shouldAnimate ? `gora-text-shimmer ${duration}s linear infinite` : undefined },
      }),
    )
  }

  return React.createElement(
    Component,
    {
      ref,
      className: cn(
        "relative inline-block bg-[length:250%_100%,auto] bg-clip-text",
        // the text sits in the muted role and the sweep passes in the primary one; both follow the theme
        "text-transparent [--base-color:hsl(var(--muted-foreground))] [--base-gradient-color:hsl(var(--foreground))]",
        "[--bg:linear-gradient(90deg,#0000_calc(50%-var(--spread)),var(--base-gradient-color),#0000_calc(50%+var(--spread)))] [background-repeat:no-repeat,padding-box]",
        className,
      ),
      style: {
        "--spread": `${dynamicSpread}px`,
        backgroundImage: `var(--bg), linear-gradient(var(--base-color), var(--base-color))`,
        backgroundPosition: "100% center",
        animation: shouldAnimate ? `gora-text-shimmer-paint ${duration}s linear infinite` : undefined,
      } as React.CSSProperties,
    },
    children,
  )
}

// Memoize component to prevent unnecessary re-renders
export const TextShimmer = React.memo(TextShimmerComponent)
