"use client"

import { useAtomValue, useSetAtom } from "jotai"
import { useCallback, useState } from "react"
import { AppearanceIcon, Square } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import { UI_KIT_PAGE } from "../../../../../shared/design-canvas/uikit"
import { FigmaImportPopover } from "../../figma-import-popover"
import { useDesignSnapshot } from "../../use-design-snapshot"
import { headerBtn, headerBtnOn, headerIcon } from "../../text-menu"
import { useMeasuredWidth } from "../../use-measured-width"
import { BrandView } from "../brand/brand-view"
import { canvasFocusAtom } from "../canvas/canvas-focus"
import { CanvasEditor } from "../canvas/canvas-editor"
import type { DesignModeViewProps } from "../registry"
import { ScreensView } from "./screens-view"
import { useDesignGenerate } from "../generate/generate-panel"
import { useIsOwner } from "../build/use-owner"

const key = (projectId: string) => `gora.designCanvas.${projectId}`
function readPref(projectId: string): boolean | null {
  try { const v = localStorage.getItem(key(projectId)); return v === "1" ? true : v === "0" ? false : null } catch { return null }
}

/** From this width of the section the brand stands beside the canvas as a column; narrower it lies over its right side. */
const BRAND_BESIDE = 1000

/**
 * The «Макет» section: the canvas editor when the project has boards (or the owner opened it), the screens map otherwise. The brand is a panel
 * beside it, the UI kit is a page of the canvas; the brand, the import from Figma and the design plugin are the icons of one floating column.
 */
export function ScreensMode(props: DesignModeViewProps) {
  const t = useT()
  const { projectId } = props
  const owner = useIsOwner()
  const [rootRef, width] = useMeasuredWidth<HTMLDivElement>()
  const [brandOpen, setBrandOpen] = useState(false)
  const setFocus = useSetAtom(canvasFocusAtom)
  const focus = useAtomValue(canvasFocusAtom)
  const [pref, setPref] = useState<boolean | null>(() => readPref(projectId))
  const docQ = trpc.design.canvasRev.useQuery({ projectId }, { retry: false, staleTime: 10_000, refetchOnWindowFocus: false })
  const design = useDesignSnapshot(projectId)
  const choose = useCallback((on: boolean) => { setPref(on); try { localStorage.setItem(key(projectId), on ? "1" : "0") } catch { /* private mode */ } }, [projectId])
  const hasBoards = (docQ.data?.boards ?? 0) > 0
  // a board asked for from another section is on the canvas, whatever was open here last
  const showCanvas = (focus?.projectId === projectId && hasBoards) || (pref ?? hasBoards)
  const gen = useDesignGenerate({ projectId, owner })
  const brandStage = design.data?.stages.brand
  const brandWaits = !!brandStage && brandStage.status !== "approved" && brandStage.files > 0
  const beside = width >= BRAND_BESIDE
  const brandWord = brandWaits ? `${t("structure.designBrand.brand.title")} · ${t("structure.layers.stage.proposed")}` : t("structure.designBrand.brand.title")
  const tools = (
    <>
      <button type="button" className={cn(headerBtn, "relative w-7", brandOpen && headerBtnOn)} aria-pressed={brandOpen} title={brandWord} aria-label={brandWord} onClick={() => setBrandOpen(!brandOpen)} data-testid="canvas-brand">
        <AppearanceIcon {...headerIcon} />
        {brandWaits ? <span className="absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full bg-amber-500" aria-hidden data-testid="canvas-brand-mark" /> : null}
      </button>
      <FigmaImportPopover projectId={projectId} />
      {gen.entry}
    </>
  )
  // One wrapper for both views: the generate panel stays open (and keeps what was typed) when a pick turns the map into the canvas.
  return (
    <div ref={rootRef} className="relative flex h-full min-h-0 min-w-0">
      <div className="relative h-full min-h-0 min-w-0 flex-1">
      {showCanvas ? <CanvasEditor projectId={projectId} chatId={props.chatId ?? undefined} onBack={() => choose(false)} tools={tools} rightTaken={brandOpen} onTakeRight={() => setBrandOpen(false)} /> : (
        <>
          <ScreensView {...props} />
          <div className="absolute right-2 top-12 z-20 flex flex-col items-center gap-0.5 rounded-lg bg-background p-1 shadow-md ring-1 ring-border" data-testid="canvas-tools">
            <button type="button" onClick={() => choose(true)} className={cn(headerBtn, "w-7")} title={t("structure.designCanvas.open")} aria-label={t("structure.designCanvas.open")} data-testid="canvas-open"><Square {...headerIcon} /></button>
            {tools}
          </div>
        </>
      )}
      </div>
      {brandOpen ? (
        <aside className={cn("h-full min-h-0 flex-shrink-0 border-l border-border", beside ? "w-[320px]" : "absolute inset-y-0 right-0 z-50 w-[min(320px,100%)] shadow-xl")} data-testid="brand-aside" data-beside={beside ? "1" : undefined}>
          <BrandView projectId={projectId} chatId={props.chatId} onClose={() => setBrandOpen(false)} onOpenKit={hasBoards ? () => { choose(true); setFocus({ projectId, page: UI_KIT_PAGE }); if (!beside) setBrandOpen(false) } : undefined} />
        </aside>
      ) : null}
      {gen.panel}
    </div>
  )
}
