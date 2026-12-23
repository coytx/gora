import { atom } from "jotai"

/** Where the canvas should stand when it opens next: a board, or a page (the UI kit). Set by another section, taken once by the canvas. */
export interface CanvasFocus { projectId: string; board?: string; page?: string }
export const canvasFocusAtom = atom<CanvasFocus | null>(null)
