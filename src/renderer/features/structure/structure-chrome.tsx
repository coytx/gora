"use client"

import { createContext, useContext, type ReactNode } from "react"

/** A rare action of the tab itself, as a row of a view's «⋯» menu. */
export interface ChromeAction { id: string; label: string; onSelect: () => void }

/**
 * What the Схема tab lends to a view that fills the whole content of a section with its own tools (the canvas editor): the tab's rare
 * actions as rows of the view's «⋯» menu, and the popovers those rows open. Such a view claims the header strip while it is shown; the
 * tab then draws none (the section itself always stands in the rail).
 */
export interface StructureChrome {
  actions: readonly ChromeAction[]
  /** The popovers of the actions: rendered beside the menu button, they open under it. */
  popovers: ReactNode
  /** Returns the release. */
  claim: () => () => void
}
export const StructureChromeContext = createContext<StructureChrome | null>(null)
export const useStructureChrome = (): StructureChrome | null => useContext(StructureChromeContext)
