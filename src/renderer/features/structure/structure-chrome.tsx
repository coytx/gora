"use client"

import { createContext, useContext, type ReactNode } from "react"

/**
 * What the Схема tab lends to a view that fills the whole content of a section with its own tools (the canvas editor): the
 * floating rail of sections, to put in its own corner. Such a view claims the header strip while it is shown; the tab then draws none.
 */
export interface StructureChrome {
  /** Returns the release. */
  claim: () => () => void
  /** The floating rail of sections, for the view that holds the header to put in its own corner; `place` are the classes of that corner. Null across the top of a phone. */
  rail: ((place: string) => ReactNode) | null
  /** The room it takes from the left edge of the view, px (0: hidden or across the top). */
  railRoom: number
}
export const StructureChromeContext = createContext<StructureChrome | null>(null)
export const useStructureChrome = (): StructureChrome | null => useContext(StructureChromeContext)

/** What floats over the left edge of a drawing (the rail of sections), px: the drawing is laid out and fitted beside it, and is panned under it. */
export const CanvasLeftContext = createContext(0)
