"use client"

import { useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { Circle, Loader2, MousePointer2, Send, Sparkle, Square, StickyNote, Type, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import { FrameGlyph } from "./canvas-glyphs"

export type Tool = "select" | "frame" | "rect" | "ellipse" | "text" | "note"
const TOOLS: ReadonlyArray<{ id: Tool; key: string; icon: (c: string) => ReactNode }> = [
  { id: "select", key: "V", icon: (c) => <MousePointer2 className={c} /> },
  { id: "frame", key: "F", icon: (c) => <FrameGlyph className={c} /> },
  { id: "rect", key: "R", icon: (c) => <Square className={c} /> },
  { id: "ellipse", key: "O", icon: (c) => <Circle className={c} /> },
  { id: "text", key: "T", icon: (c) => <Type className={c} /> },
  { id: "note", key: "C", icon: (c) => <StickyNote className={c} /> },
]

/** The bar over the bottom of the canvas (36 px high, radius 12, padding 4; its controls are 28 px with radius 8): the tools, then «Спросить ИИ» whose chip says what the request is about (the selection). */
export function BottomBar(p: { tool: Tool; onTool: (t: Tool) => void; canEdit: boolean; chip: string | null; onClearChip: () => void; onSend: (text: string) => Promise<boolean>; canAsk: boolean; suggestions: readonly string[]; /** A short line over the pill: the hint of the picked tool, or what an agent just drew. */ above?: ReactNode; /** A narrow canvas: the pill holds the tools and one «Спросить ИИ» button; the button turns the whole pill into the request field. */ compact?: boolean }) {
  const t = useT()
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  // the ready-made requests are offered when the owner is about to type, not all the time over the canvas
  const [focused, setFocused] = useState(false)
  const [asking, setAsking] = useState(false)
  // a phone: beside the tools (the phone shell gives each a finger-sized button) the pill has room for two letters, not for the words
  const wrap = useRef<HTMLDivElement | null>(null)
  const toolsEl = useRef<HTMLDivElement | null>(null)
  const [tight, setTight] = useState(false)
  useLayoutEffect(() => {
    const el = wrap.current
    if (!el || typeof ResizeObserver === "undefined") return
    const measure = () => { const tools = toolsEl.current?.offsetWidth ?? 0; if (tools > 0 && el.clientWidth > 0) setTight(tools + 170 > el.clientWidth) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const send = async () => {
    const v = text.trim()
    if (!v || busy || !p.canAsk) return
    setBusy(true)
    try { if (await p.onSend(v)) { setText(""); setAsking(false) } } finally { setBusy(false) }
  }
  const showTools = !p.compact || !asking
  const showAsk = !p.compact || asking
  // 28 px square; the width is not `w-7`, which the phone shell reads as «keep this size»: on a phone the tools grow to its 44 px target
  const toolBtn = (on: boolean) => cn("flex h-7 w-[1.75rem] flex-shrink-0 items-center justify-center rounded-md disabled:opacity-40", on ? "bg-foreground/[0.12] text-foreground" : "text-foreground/75 hover:bg-foreground/[0.08] hover:text-foreground")
  return (
    <div ref={wrap} className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex flex-col items-center gap-2 px-3">
      {p.above}
      {showAsk && focused && text === "" && p.canAsk ? (
        <div className="pointer-events-auto flex max-w-full flex-wrap justify-center gap-1.5" data-testid="canvas-ask-suggestions">
          {p.suggestions.map((s) => <button key={s} type="button" className="h-6 max-w-[240px] truncate rounded-md bg-background px-2 text-meta text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground" onPointerDown={(e) => e.preventDefault()} onClick={() => setText(s)}>{s}</button>)}
        </div>
      ) : null}
      <div className={cn("pointer-events-auto flex min-h-9 max-w-full items-center gap-1 rounded-lg bg-background p-1 shadow-md ring-1 ring-border", p.compact && !asking ? "" : "w-full max-w-[560px]")} data-testid="canvas-bottom-bar" data-asking={p.compact && asking ? "1" : undefined}>
        {showTools ? (
          <div ref={toolsEl} className="flex flex-shrink-0 items-center gap-0.5" role="toolbar" aria-label={t("structure.designCanvasEditor.tools")} data-testid="canvas-tools">
            {TOOLS.map((tl) => (
              <button key={tl.id} type="button" disabled={!p.canEdit && tl.id !== "select"} onClick={() => p.onTool(tl.id)} aria-pressed={p.tool === tl.id} title={`${t(`structure.designCanvasEditor.tool.${tl.id}`)} (${tl.key})`} aria-label={t(`structure.designCanvasEditor.tool.${tl.id}`)} className={toolBtn(p.tool === tl.id)} data-testid={`canvas-tool-${tl.id}`}>
                {tl.icon("h-[18px] w-[18px]")}
              </button>
            ))}
          </div>
        ) : (
          <button type="button" className={toolBtn(false)} onClick={() => setAsking(false)} title={t("structure.designCanvasEditor.tools")} aria-label={t("structure.designCanvasEditor.tools")} data-testid="canvas-ask-close"><X className="h-[18px] w-[18px]" /></button>
        )}
        {showTools ? <span className="h-4 w-px flex-shrink-0 bg-border" /> : null}
        {showAsk ? (
          <>
            <Sparkle className="ml-1.5 h-4 w-4 flex-shrink-0 text-muted-foreground" aria-hidden />
            <div className="flex min-w-0 flex-1 items-center gap-1.5">
              {p.chip ? (
                <span className="flex h-5 max-w-[160px] flex-shrink-0 items-center gap-1 rounded-sm bg-foreground/[0.08] px-1.5 text-meta text-foreground" data-testid="canvas-ask-chip">
                  <span className="truncate">{p.chip}</span>
                  <button type="button" onClick={p.onClearChip} aria-label={t("structure.designCanvasEditor.clearSelection")} title={t("structure.designCanvasEditor.clearSelection")} className="flex-shrink-0"><X className="h-3 w-3" /></button>
                </span>
              ) : null}
              <input
                value={text}
                autoFocus={p.compact}
                onChange={(e) => setText(e.target.value)}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send() } else if (e.key === "Escape" && p.compact) setAsking(false); e.stopPropagation() }}
                placeholder={p.canAsk ? t("structure.designCanvasEditor.askPlaceholder") : t("structure.designCanvasEditor.askNoChat")}
                disabled={!p.canAsk}
                className="h-7 min-w-0 flex-1 bg-transparent text-caption text-foreground outline-none placeholder:text-muted-foreground disabled:opacity-60"
                aria-label={t("structure.designCanvasEditor.ask")}
                data-testid="canvas-ask-input"
              />
            </div>
            <button type="button" onClick={() => void send()} disabled={!text.trim() || busy || !p.canAsk} title={t("structure.designCanvasEditor.askSend")} aria-label={t("structure.designCanvasEditor.askSend")} className="flex h-7 w-[1.75rem] flex-shrink-0 items-center justify-center rounded-md bg-primary text-primary-foreground hover:bg-primary/90 disabled:bg-transparent disabled:text-foreground/35" data-testid="canvas-ask-send">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" strokeWidth={2} />}
            </button>
          </>
        ) : (
          <button type="button" disabled={!p.canAsk} onClick={() => setAsking(true)} title={p.canAsk ? t("structure.designCanvasEditor.askPlaceholder") : t("structure.designCanvasEditor.askNoChat")} aria-label={t("structure.designCanvasEditor.askPlaceholder")} className="flex h-7 flex-shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md pl-1.5 pr-2 text-caption text-foreground hover:bg-foreground/[0.08] disabled:opacity-50" data-testid="canvas-ask-open">
            <Sparkle className="h-4 w-4 flex-shrink-0" aria-hidden />
            {t(p.compact && tight ? "structure.designCanvasEditor.askShort" : "structure.designCanvasEditor.askPlaceholder")}
          </button>
        )}
      </div>
    </div>
  )
}
