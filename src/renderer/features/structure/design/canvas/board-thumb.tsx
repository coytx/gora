"use client"

import { useEffect, useMemo, useRef, useState } from "react"
import { parseBoard } from "../../../../../shared/design-canvas/format"
import { mediaRefsOf } from "../../../../../shared/design-canvas/media"
import type { Board, CanvasDocument } from "../../../../../shared/design-canvas/model"
import { screenBase } from "../../../../../shared/design-canvas/plan"
import { renderBoard } from "../../../../../shared/design-canvas/render"
import { isUiKitBoard } from "../../../../../shared/design-canvas/uikit"
import { trpc } from "../../../../lib/trpc"
import { useStructurePollOptions } from "../../structure-poll"
import { useProjectFonts } from "./use-project-fonts"
import { cn } from "../../../../lib/utils"
import { useMeasuredWidth } from "../../use-measured-width"
import { objectUrlOf } from "./media-url"
import { RNodeView } from "./rnode-react"

export interface CanvasLibrary { doc: Pick<CanvasDocument, "boards" | "variables">; fontCss: string; fonts: string[] }

/** The boards of the project for a view that only shows them (no editing): read again when the canvas changes. Null while there are none. */
export function useCanvasLibrary(projectId: string): CanvasLibrary | null {
  const revQ = trpc.design.canvasRev.useQuery({ projectId }, useStructurePollOptions(20_000))
  const has = (revQ.data?.boards ?? 0) > 0
  const docQ = trpc.design.canvasDoc.useQuery({ projectId, known: {} }, { enabled: has, retry: false, staleTime: Infinity })
  const fontQ = trpc.design.canvasFontCss.useQuery(undefined, { enabled: has, staleTime: Infinity, retry: false })
  const ownFonts = useProjectFonts(projectId, has)
  const rev = revQ.data?.rev
  const held = docQ.data?.rev
  const { refetch } = docQ
  useEffect(() => { if (rev !== undefined && held !== undefined && rev !== held) void refetch() }, [rev, held, refetch])
  return useMemo(() => {
    if (!docQ.data || !fontQ.data) return null
    const boards = docQ.data.boards.flatMap((e) => { const b = parseBoard(e.text).board; return b ? [b] : [] })
    return { doc: { boards, variables: docQ.data.variables as CanvasDocument["variables"] }, fontCss: fontQ.data.css + (ownFonts.data?.css ?? ""), fonts: ownFonts.data?.families ?? [] }
  }, [docQ.data, fontQ.data, ownFonts.data])
}

const PHONE_BELOW = 700
const isPhone = (b: Board): boolean => (b.nodes[0]?.w ?? 0) < PHONE_BELOW
/** The boards that show a screen: not the kits, not the drawings of the earlier format. */
const screenBoards = (boards: readonly Board[]): Board[] => boards.filter((b) => b.header.page !== "kit" && b.header.page !== "v1" && !isUiKitBoard(b))
/** Every board of a screen: those with its key, and those that carry no key but the same name («Главная · компьютер (v4)» beside «Главная · компьютер»). */
function familyOf(own: readonly Board[], screen: { key: string; name: string }): Board[] {
  const keyed = own.filter((b) => b.header.screen === screen.key)
  const names = new Set([screenBase(screen.name), ...keyed.map((b) => screenBase(b.header.name))])
  return [...keyed, ...own.filter((b) => !b.header.screen && names.has(screenBase(b.header.name)))]
}
/** The large board and the phone one of a family: the approved one, else the newest. */
function pairOf(family: readonly Board[]): Board[] {
  const best = (list: Board[]): Board[] => [...list].sort((a, b) => Number(b.header.status === "approved") - Number(a.header.status === "approved") || b.header.x - a.header.x).slice(0, 1)
  return [...best(family.filter((b) => !isPhone(b))), ...best(family.filter(isPhone))]
}
export const boardsOfScreen = (boards: readonly Board[], screen: { key: string; name: string }): Board[] => pairOf(familyOf(screenBoards(boards), screen))

/** Screens that are drawn but that nobody described: they have a mockup and no row of their own. */
export function looseScreens(boards: readonly Board[], screens: readonly { key: string; name: string }[]): Array<{ name: string; boards: Board[] }> {
  const own = screenBoards(boards)
  const taken = new Set(screens.flatMap((s) => familyOf(own, s)))
  const groups = new Map<string, Board[]>()
  for (const b of own) if (!taken.has(b)) { const k = screenBase(b.header.name); const g = groups.get(k); if (g) g.push(b); else groups.set(k, [b]) }
  return [...groups.values()].map((g) => ({ name: g[0]!.header.name.split(/\s+[·|/—–-]\s+|\s*\(/)[0]!.trim(), boards: pairOf(g) }))
}

/** The top of one board, drawn by the renderer of the canvas and scaled to its box; nothing is drawn until it comes into sight. */
function Thumb({ projectId, board, library, className }: { projectId: string; board: Board; library: CanvasLibrary; className?: string }) {
  const [ref, width] = useMeasuredWidth<HTMLSpanElement>()
  const box = useRef<HTMLSpanElement | null>(null)
  const [near, setNear] = useState(false)
  useEffect(() => {
    if (near || !box.current) return
    if (typeof IntersectionObserver === "undefined") { setNear(true); return }
    const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) setNear(true) }, { rootMargin: "300px" })
    io.observe(box.current)
    return () => io.disconnect()
  }, [near])
  // the pictures of the board itself and of the components it may take from
  const refs = useMemo(() => (near ? mediaRefsOf([board, ...library.doc.boards.filter(isUiKitBoard)]).slice(0, 120) : []), [near, board, library])
  const mediaQ = trpc.design.canvasMedia.useQuery({ projectId, refs }, { enabled: refs.length > 0, staleTime: Infinity, gcTime: 60_000, retry: false })
  const [urls, setUrls] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!mediaQ.data) return
    const next = Object.fromEntries(Object.entries(mediaQ.data.media).map(([k, v]) => [k, objectUrlOf(v)]))
    setUrls(next)
    return () => { for (const u of Object.values(next)) if (u.startsWith("blob:")) URL.revokeObjectURL(u) }
  }, [mediaQ.data])
  const tree = useMemo(() => (near ? renderBoard({ ...board, header: { ...board.header, x: 0, y: 0 } }, { doc: library.doc, theme: "light", fonts: library.fonts, media: (src) => urls[src] ?? null }) : null), [near, board, library, urls])
  const w = board.nodes[0]?.w ?? 390
  return (
    <span ref={box} className={cn("relative block min-w-0 overflow-hidden rounded-md bg-foreground/[0.05] ring-1 ring-border", className)} data-testid="board-thumb" data-board={board.header.id}>
      <span ref={ref} className="absolute inset-0 block" />
      {tree && width > 0 ? <span className="pointer-events-none absolute left-0 top-0 block origin-top-left" style={{ width: w, transform: `scale(${width / w})` }} aria-hidden><RNodeView node={tree} /></span> : null}
    </span>
  )
}

/** The mockup of a screen: the large board with the phone one beside it. */
export function ScreenMockup({ projectId, boards, library, title, onOpen }: { projectId: string; boards: readonly Board[]; library: CanvasLibrary; title: string; onOpen: (boardId: string) => void }) {
  if (boards.length === 0) return null
  const wide = boards.find((b) => !isPhone(b)), phone = boards.find(isPhone)
  return (
    <button type="button" title={title} aria-label={title} onClick={(e) => { e.stopPropagation(); onOpen((wide ?? phone)!.header.id) }} className={cn("flex h-[150px] w-full min-w-0 gap-2 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-foreground/40", !wide && "justify-center")} data-testid="build-mockup">
      {wide ? <Thumb projectId={projectId} board={wide} library={library} className="h-full flex-1" /> : null}
      {phone ? <Thumb projectId={projectId} board={phone} library={library} className={cn("h-full flex-shrink-0", wide ? "w-[70px]" : "w-[110px]")} /> : null}
    </button>
  )
}
