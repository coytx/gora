// Types of the wrapper. The shapes are those of the TypeScript it replaces; import its own types where they are needed.
import type { InitInput, InitOutput, SyncInitInput } from "./gora_web.js"

export function init(input?: InitInput | Promise<InitInput>): Promise<InitOutput>
export function initSync(input: { module: SyncInitInput } | SyncInitInput): InitOutput

export interface Pt { x: number; y: number }
export interface Rect extends Pt { w: number; h: number }
export interface LayoutResult { nodes: Map<string, Rect>; edges: Map<string, { points: Pt[]; label?: Rect }> }
export const FLOW_KEYS: string[]

export class GraphView {
  layoutStructure(nodes: readonly object[], edges: readonly object[], opts?: { aspect?: number }): LayoutResult
  layoutGrid(nodes: readonly object[], room: { width: number; height: number }): LayoutResult
  setBoxes(rects: ReadonlyMap<string, Rect>, containers: Iterable<string>): void
  routeAround(requests: readonly { id: string; from: string; to: string }[], opts?: { streetX?: number; streetY?: number; apart?: boolean }): Map<string, Pt[]>
  setFlow(steps: readonly object[], t: (key: string) => string): void
  layoutFlow<T = unknown>(opts?: { expanded?: Iterable<string>; collapsed?: Iterable<string> }): T
  setSequence(actors: readonly object[], items: readonly object[]): void
  layoutSequence<T = unknown>(width: number): T
  free(): void
}

export interface Tree { tag: string; attrs?: Record<string, string>; style?: Record<string, string>; children?: Array<Tree | string>; html?: string }
export interface Board<H = object, N = object> { header: H; nodes: N[] }
export interface Changes { changed: boolean; header?: object; nodes?: Array<number | object>; ids?: string[]; id?: string }
export function applyPatch(old: Tree | undefined, patch: unknown): Tree
export function applyChanges<B extends Board>(board: B, answer: Changes): B

export class DesignDoc {
  setBoard(text: string): string
  removeBoard(id: string): void
  setOrder(ids: string[]): void
  boardText(id: string): string
  setVariables(text: string): void
  setFonts(fonts: string[]): void
  setMedia(src: string, url?: string): void
  render(id: string, theme: "light" | "dark"): Tree
  outdated(id: string, theme: "light" | "dark"): Tree | undefined
  renderWhole(id: string, theme: "light" | "dark"): Tree
  setFields(board: string, node: string, patch: object): Changes
  setMany(board: string, patches: [string, object][]): Changes
  setText(board: string, node: string, characters: string): Changes
  setSolidFill(board: string, node: string, color: string, current?: object[]): Changes
  setPosition(board: string, x: number, y: number): Changes
  deleteNodes(board: string, ids: string[]): Changes
  duplicateNodes(board: string, ids: string[], offset?: Pt): Changes
  copyNodes(board: string, ids: string[]): boolean
  pasteNodes(board: string, parent?: string, offset?: Pt): Changes
  moveNodes(board: string, ids: string[], parent: string, index?: number, abs?: ReadonlyMap<string, Rect>): Changes
  shiftOrder(board: string, ids: string[], direction: 1 | -1): Changes
  groupNodes(board: string, ids: string[], name: string): Changes
  ungroupNode(board: string, id: string): Changes
  insertShape(board: string, kind: "FRAME" | "RECTANGLE" | "ELLIPSE" | "TEXT", box: Rect, name: string, parent: string): Changes
  renameNode(board: string, id: string, name: string): Changes
  alignNodes(board: string, ids: string[], how: "left" | "hcenter" | "right" | "top" | "vcenter" | "bottom"): Changes
  dragStart(board: string, kind: string, items: readonly { id: string; startBox: Rect; local: Rect; lin: [number, number, number, number]; flow: boolean; root: boolean }[], frame: Rect, others: readonly Rect[], plain: boolean): void
  dragDuplicate(): string[]
  dragMove(dx: number, dy: number, zoom: number, keys?: { meta?: boolean; shift?: boolean; alt?: boolean }): { box: Rect; board: Pt; guides: { axis: "x" | "y"; at: number; from: number; to: number }[]; marks: { x1: number; y1: number; x2: number; y2: number; label: string }[] }
  dragEnd(commit: boolean): Changes
  free(): void
}
