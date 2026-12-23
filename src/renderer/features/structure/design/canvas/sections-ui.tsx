import { memo, useEffect, useRef, type SVGProps } from "react"
import type { SectionBox } from "../../../../../shared/design-canvas/sections"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import { Section, TextField } from "./fields"

/** Two frames one over the other: boards put into sections. */
export function SectionsGlyph(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <rect x="3" y="3.5" width="18" height="7.5" rx="2" />
      <rect x="3" y="14" width="18" height="6.5" rx="2" />
      <path d="M7 7.25h4M7 17.25h7" />
    </svg>
  )
}

/** The frames of the sections, under the boards: the name on top is the handle a section is picked and carried by. */
export const SectionFrames = memo(function SectionFrames({ frames, zoom, picked, target, renaming, counts, onRename, onRenameEnd }: {
  frames: ReadonlyMap<string, SectionBox>
  zoom: number
  picked: string | null
  /** The section a carried board would join. */
  target: string | null
  renaming: string | null
  counts: ReadonlyMap<string, number>
  onRename: (from: string, to: string) => void
  onRenameEnd: () => void
}) {
  const line = 1 / zoom
  return (
    <>
      {[...frames].map(([name, f]) => {
        const on = picked === name || target === name
        const room = f.w * zoom
        return (
          <div
            key={name}
            data-section={name}
            data-testid="canvas-section"
            className={cn("pointer-events-none absolute", target === name ? "bg-[#0a4dff]/[0.08]" : "bg-foreground/[0.035]")}
            style={{ left: f.x, top: f.y, width: f.w, height: f.h, borderRadius: 12 * line, boxShadow: `0 0 0 ${on ? 1.5 * line : line}px ${on ? "#0a4dff" : "hsl(var(--foreground) / 0.14)"}` }}
          >
            <div className="absolute bottom-full left-0 origin-bottom-left pb-1.5" style={{ transform: `scale(${line})` }}>
              {renaming === name ? <SectionNameField name={name} onDone={(to) => { if (to && to !== name) onRename(name, to); onRenameEnd() }} /> : (
                <div
                  data-section-title={name}
                  data-testid="canvas-section-title"
                  title={name}
                  className={cn("pointer-events-auto flex h-6 cursor-grab items-center gap-1.5 rounded-md px-2 text-caption font-medium active:cursor-grabbing", on ? "bg-[#0a4dff] text-white" : "bg-foreground/[0.08] text-foreground hover:bg-foreground/[0.14]")}
                  style={{ maxWidth: Math.max(28, room) }}
                >
                  <span className="min-w-0 truncate">{name}</span>
                  {room > 120 ? <span className={cn("flex-shrink-0 font-normal tabular-nums", on ? "text-white/70" : "text-muted-foreground")}>{counts.get(name) ?? 0}</span> : null}
                </div>
              )}
            </div>
          </div>
        )
      })}
    </>
  )
})

function SectionNameField({ name, onDone }: { name: string; onDone: (to: string | null) => void }) {
  const el = useRef<HTMLInputElement | null>(null)
  const done = useRef(false)
  const end = (to: string | null) => { if (done.current) return; done.current = true; onDone(to) }
  useEffect(() => { el.current?.focus(); el.current?.select() }, [])
  return (
    <input
      ref={el}
      defaultValue={name}
      maxLength={120}
      size={Math.max(8, name.length + 2)}
      className="pointer-events-auto h-6 rounded-md border border-[#0a4dff] bg-background px-1.5 text-caption font-medium text-foreground outline-none"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") end(e.currentTarget.value.trim() || null); else if (e.key === "Escape") end(null) }}
      onBlur={(e) => end(e.currentTarget.value.trim() || null)}
      data-testid="canvas-section-name"
    />
  )
}

/** The inspector of a picked section: its name, and what can be done with it as a whole. */
export function SectionPanel({ name, count, canEdit, onRename, onTidy, onDissolve }: { name: string; count: number; canEdit: boolean; onRename: (to: string) => void; onTidy: () => void; onDissolve: () => void }) {
  const t = useT()
  const k = (s: string, v?: Record<string, string | number>) => t(`structure.designCanvasEditor.section.${s}`, v)
  const btn = "flex h-7 min-w-0 flex-1 items-center justify-center rounded-md bg-foreground/[0.06] px-2 text-caption text-foreground hover:bg-foreground/[0.1] disabled:opacity-50"
  return (
    <div className="flex flex-col gap-2.5" data-testid="canvas-section-panel">
      <div className="flex min-w-0 items-baseline gap-1.5">
        <p className="min-w-0 truncate text-caption font-medium text-foreground" title={name}>{name}</p>
        <p className="flex-shrink-0 text-meta text-muted-foreground">{k("one")}</p>
      </div>
      <Section title={t("structure.designCanvasEditor.boardName")}>
        <TextField value={name} disabled={!canEdit} onCommit={(v) => { if (v.trim()) onRename(v.trim()) }} testId="canvas-section-rename" />
      </Section>
      <Section title={k("boards", { count })}>
        <div className="flex gap-1.5">
          <button type="button" className={btn} disabled={!canEdit} onClick={onTidy} title={k("tidyTitle")} data-testid="canvas-section-tidy"><span className="truncate">{k("tidy")}</span></button>
          <button type="button" className={btn} disabled={!canEdit} onClick={onDissolve} title={k("dissolveTitle")} data-testid="canvas-section-dissolve"><span className="truncate">{k("dissolve")}</span></button>
        </div>
      </Section>
    </div>
  )
}
