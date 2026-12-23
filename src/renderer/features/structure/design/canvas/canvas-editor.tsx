"use client"

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { toast } from "sonner"
import { getSubChatStatus } from "../../../agents/stores/sub-chat-status"
import { useAgentSubChatStore } from "../../../agents/stores/sub-chat-store"
import { parseBoard } from "../../../../../shared/design-canvas/format"
import { mediaRefsOf } from "../../../../../shared/design-canvas/media"
import type { Board, CanvasDocument } from "../../../../../shared/design-canvas/model"
import type { Placement } from "../../../../../shared/design-canvas/sections"
import type { CanvasTheme } from "../../../../../shared/design-canvas/tokens"
import { ArrowLeft, FileJson, Loader2 } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { useRefetchOnRev, useStructurePollOptions } from "../../structure-poll"
import { useProjectFonts } from "./use-project-fonts"
import { useIsOwner } from "../build/use-owner"
import { boardText, useBoardHistory } from "./board-history"
import { useDesignLinks } from "../links/use-design-links"
import { CanvasEditorView } from "./canvas-editor-view"
import { useStructureChrome } from "../../structure-chrome"
import { useAtom } from "jotai"
import { canvasFocusAtom } from "./canvas-focus"
import { objectUrlOf } from "./media-url"

export { boardText, useBoardHistory }

/** A board at another place; no section when none is given. */
const placed = (b: Board, at: { x: number; y: number; section?: string }): Board => {
  const { section: _was, ...header } = b.header
  return { ...b, header: { ...header, x: at.x, y: at.y, ...(at.section ? { section: at.section } : {}) } }
}

/** How often the revision key is asked: an agent drawing shows up within a few seconds. */
const POLL_MS = 4_000
/** The «agent drew» note stays this long. */
const AGENT_NOTE_MS = 30_000

interface ServerMeta { index: CanvasDocument["index"]; variables: CanvasDocument["variables"]; components: CanvasDocument["components"]; styles: CanvasDocument["styles"] }

/**
 * The canvas editor of a project: the server's document, edits kept here until the owner saves them one board at a time
 * (`design.canvasBoardSave`, owner only: the server refuses anyone else, this only keeps the button honest).
 *
 * Staying in step with the server is cheap: every few seconds only a revision key is asked (`canvasRev`, file stats on the server); when it
 * changes the document is fetched with the keys of the boards held, so only boards that changed come back with their text, and
 * images are fetched on their own (`canvasMedia`) for the refs that are not held yet. A board with unsaved edits is never replaced.
 */
export function CanvasEditor({ projectId, chatId, onBack, tools, rightTaken, onTakeRight }: { projectId: string; chatId?: string; onBack?: () => void; /** The host's own tools (the brand, the import): a floating column under the toolbar. */ tools?: ReactNode; /** The host's panel stands at the right instead of the inspector. */ rightTaken?: boolean; onTakeRight?: () => void }) {
  const t = useT()
  const owner = useIsOwner()
  const chrome = useStructureChrome()
  // another section asked for a board or a page (the mockup of a screen in «Вёрстка», the UI kit from the brand)
  const [focus, setFocus] = useAtom(canvasFocusAtom)
  const focusHere = focus?.projectId === projectId ? focus : null
  const dropFocus = useCallback(() => setFocus(null), [setFocus])
  const revQ = trpc.design.canvasRev.useQuery({ projectId }, useStructurePollOptions(POLL_MS))
  const fontQ = trpc.design.canvasFontCss.useQuery(undefined, { staleTime: Infinity, retry: false, refetchOnWindowFocus: false })
  // the families the import downloaded into the project (Google Fonts): drawn in themselves, here and in the server PNG
  const projFonts = useProjectFonts(projectId)
  const saveM = trpc.design.canvasBoardSave.useMutation()
  const importM = trpc.design.canvasImportJson.useMutation()
  const syncM = trpc.design.canvasLinksSync.useMutation()
  // the links mode: the requests the picker offers and what the checks and the proposals say (both are reads; a save refreshes them)
  // the findings follow the boards (refetched below) and, rarely changing, the server's requests
  const linkChecksQ = trpc.design.canvasLinkChecks.useQuery({ projectId }, useStructurePollOptions(60_000))
  useRefetchOnRev(`canvasLinkChecks:${projectId}`, revQ.data, () => utilsRef.current.design.canvasLinkChecks.invalidate())
  const { wire: linksWire } = useDesignLinks(projectId)
  const linksProp = useMemo(() => ({
    endpoints: linksWire.requests.map((r) => ({ key: r.key, label: r.label, inCode: r.inCode, inPlan: r.inPlan, boundPlanned: r.boundPlanned })),
    findings: linkChecksQ.data?.findings ?? [],
    suggestions: linkChecksQ.data?.suggestions ?? [],
  }), [linksWire.requests, linkChecksQ.data])
  const utils = trpc.useUtils()
  const utilsRef = useRef(utils)
  utilsRef.current = utils
  const [theme, setTheme] = useState<CanvasTheme>("light")
  const [saving, setSaving] = useState(false)
  const [meta, setMeta] = useState<ServerMeta | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [v1, setV1] = useState<ReadonlySet<string>>(new Set())
  const [media, setMedia] = useState<Record<string, string>>({})
  const hist = useBoardHistory([])
  // what the server holds, per board: the text it had when we last took it or saved it. `dirty` is derived from it, so a save makes the board clean.
  const [baseline, setBaseline] = useState<ReadonlyMap<string, string>>(new Map())
  const known = useRef(new Map<string, { key: string; id: string }>())
  const lastRev = useRef("")
  const pulling = useRef(false)
  /** A reload that failed is told once, not on every try. */
  const failNoted = useRef(false)
  const loadedOnce = useRef(false)
  const [agent, setAgent] = useState<{ text: string } | null>(null)
  const agentTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latest = useRef({ boards: hist.boards, baseline })
  latest.current = { boards: hist.boards, baseline }
  const dirty = useMemo(() => new Set(hist.boards.filter((b) => baseline.get(b.header.id) !== boardText(b)).map((b) => b.header.id)), [hist.boards, baseline])

  const announce = useCallback((names: string[]) => {
    if (names.length === 0) return
    const unique = [...new Set(names)]
    setAgent({ text: unique.length === 1 ? t("structure.designCanvasEditor.agentOne", { name: unique[0]! }) : t("structure.designCanvasEditor.agentMany", { count: unique.length }) })
    if (agentTimer.current) clearTimeout(agentTimer.current)
    agentTimer.current = setTimeout(() => setAgent(null), AGENT_NOTE_MS)
  }, [t])
  useEffect(() => () => { if (agentTimer.current) clearTimeout(agentTimer.current) }, [])

  /** Boards whose new place is on its way to the server: what it still says about it is not taken over. */
  const placing = useRef(new Map<string, { x: number; y: number; section?: string }>())
  const pull = useCallback(async () => {
    if (pulling.current) return
    pulling.current = true
    try {
      const r = await utilsRef.current.design.canvasDoc.fetch({ projectId, known: Object.fromEntries([...known.current].map(([path, v]) => [path, v.key])) }, { staleTime: 0, gcTime: 0 })
      const { boards: held, baseline: base } = latest.current
      const isDirty = (b: Board) => base.get(b.header.id) !== boardText(b)
      const byId = new Map(held.map((b) => [b.header.id, b] as const))
      const nextBase = new Map(base)
      const v1Next = new Set<string>()
      let changed = false
      const touched: string[] = []
      const present = new Set(r.paths)
      for (const [path, v] of [...known.current]) {
        if (present.has(path)) continue
        known.current.delete(path)
        const gone = byId.get(v.id)
        if (gone && !isDirty(gone)) { byId.delete(v.id); nextBase.delete(v.id); changed = true; touched.push(gone.header.name) }
      }
      for (const entry of r.boards) {
        const held1 = byId.get(entry.id)
        // the very text that is held (it was saved or placed from here): nothing to read
        if (held1 && boardText(held1) === entry.text) { nextBase.set(entry.id, entry.text); known.current.set(entry.path, { key: entry.key, id: entry.id }); if (entry.v1) v1Next.add(entry.id); continue }
        const read = parseBoard(entry.text).board
        if (!read) continue
        const at = placing.current.get(entry.id)
        const parsed: Board = at ? placed(read, at) : read
        if (entry.v1) v1Next.add(entry.id)
        const local = byId.get(entry.id)
        const text = boardText(parsed)
        if (!local) { byId.set(entry.id, parsed); nextBase.set(entry.id, text); changed = true; touched.push(parsed.header.name); known.current.set(entry.path, { key: entry.key, id: entry.id }); continue }
        if (boardText(local) === text) { nextBase.set(entry.id, text); known.current.set(entry.path, { key: entry.key, id: entry.id }); continue }
        if (isDirty(local)) continue // the owner's unsaved edits stay; the board is asked for again at the next change
        byId.set(entry.id, parsed); nextBase.set(entry.id, text); changed = true; touched.push(parsed.header.name)
        known.current.set(entry.path, { key: entry.key, id: entry.id })
      }
      if (changed) {
        // keep the order of the files on the server; boards only held here (unsaved) go last
        const order = r.paths.map((path) => known.current.get(path)?.id).filter((id): id is string => !!id)
        const seen = new Set(order)
        const merged = [...order, ...[...byId.keys()].filter((id) => !seen.has(id))].flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))
        if (loadedOnce.current) {
          // what the server holds now came from somewhere else (an agent): it is a step of the history, so «Отменить» takes it back
          hist.external(merged)
          announce(touched)
        } else hist.set(merged)
      }
      setBaseline(nextBase)
      setV1((cur) => new Set([...cur, ...v1Next]))
      setMeta({ index: r.index as ServerMeta["index"], variables: r.variables as ServerMeta["variables"], components: r.components as ServerMeta["components"], styles: r.styles as ServerMeta["styles"] })
      lastRev.current = r.rev
      loadedOnce.current = true
      failNoted.current = false
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
      // the canvas on screen is no longer what the server holds: say so instead of showing old colours and boards as if they were current
      if (loadedOnce.current && !failNoted.current) { failNoted.current = true; toast.warning(t("structure.designCanvas.loadFailed")) }
    } finally {
      pulling.current = false
    }
    // `hist.set` is stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId])

  // the first load, and every change of the revision after it
  useEffect(() => { void pull() }, [pull])
  useEffect(() => {
    const rev = revQ.data?.rev
    if (rev !== undefined && rev !== lastRev.current) void pull()
    // every answer of the poll is looked at, not only a new revision: a reload that failed is tried again
  }, [revQ.data?.rev, revQ.dataUpdatedAt, pull])

  // images: only the refs that are drawn and not held yet
  const asked = useRef(new Set<string>())
  const held = useRef<string[]>([])
  const gone = useRef(false)
  useEffect(() => {
    gone.current = false
    return () => { gone.current = true; for (const u of held.current) if (u.startsWith("blob:")) URL.revokeObjectURL(u); held.current = [] }
  }, [])
  const refs = useMemo(() => mediaRefsOf(hist.boards), [hist.boards])
  useEffect(() => {
    const missing = refs.filter((r) => !(r in media) && !asked.current.has(r))
    if (missing.length === 0) return
    for (const r of missing) asked.current.add(r)
    void utilsRef.current.design.canvasMedia.fetch({ projectId, refs: missing.slice(0, 400) }, { staleTime: 0, gcTime: 0 }).then((m) => {
      const urls = Object.fromEntries(Object.entries(m.media).map(([ref, data]) => [ref, objectUrlOf(data)]))
      if (gone.current) { for (const u of Object.values(urls)) if (u.startsWith("blob:")) URL.revokeObjectURL(u); return }
      held.current.push(...Object.values(urls))
      setMedia((cur) => ({ ...cur, ...urls }))
    }).catch(() => { for (const r of missing) asked.current.delete(r) })
  }, [refs, media, projectId])

  /** Any edit after the agent step makes «Отменить» on the note point at the wrong step, so the note goes. */
  const dropAgent = useCallback(() => { setAgent(null); if (agentTimer.current) clearTimeout(agentTimer.current) }, [])
  const onEdit = useCallback((id: string, next: Board, group?: string) => { dropAgent(); hist.edit(id, next, group) }, [dropAgent, hist.edit])
  const onAddBoard = useCallback((b: Board) => { dropAgent(); hist.add(b) }, [dropAgent, hist.add])

  /**
   * Boards get another place or section. It is no edit of a drawing: it goes to the server at once, into the header of the files, and needs
   * no «Сохранить»; here it shows before the server answers. «Отменить» puts the boards back like any other step.
   */
  const placeM = trpc.design.canvasPlace.useMutation()
  const onPlace = useCallback((moves: Placement[]) => {
    dropAgent()
    const { boards, baseline: base } = latest.current
    const to = new Map(moves.map((m) => [m.id, m] as const))
    const clean = new Set(boards.filter((b) => to.has(b.header.id) && base.get(b.header.id) === boardText(b)).map((b) => b.header.id))
    const spots = new Map<string, { x: number; y: number; section?: string }>()
    const next = boards.map((b) => {
      const m = to.get(b.header.id)
      if (!m) return b
      const section = m.section === undefined ? b.header.section : m.section ?? undefined
      const at = { x: m.x, y: m.y, ...(section ? { section } : {}) }
      spots.set(b.header.id, at)
      return placed(b, at)
    })
    if (!spots.size) return
    const textsOf = (list: readonly Board[]) => (cur: ReadonlyMap<string, string>) => { const n = new Map(cur); for (const b of list) if (clean.has(b.header.id)) n.set(b.header.id, boardText(b)); return n }
    hist.external(next)
    setBaseline(textsOf(next))
    for (const [id, at] of spots) placing.current.set(id, at)
    const settle = () => { for (const [id, at] of spots) if (placing.current.get(id) === at) placing.current.delete(id) }
    placeM.mutateAsync({ projectId, moves: moves.map((m) => ({ id: m.id, x: m.x, y: m.y, ...(m.section !== undefined ? { section: m.section } : {}) })) }).then((r) => {
      settle()
      // the files are what is shown here already: they are not fetched again
      for (const [path, v] of known.current) { const key = r.keys[path]; if (key) known.current.set(path, { ...v, key }) }
    }).catch((error: unknown) => {
      settle()
      toast.error(error instanceof Error ? error.message : t("structure.designCanvas.saveFailed"))
      // back to where the server has them; what an agent drew meanwhile stays
      const was = new Map(boards.map((b) => [b.header.id, b.header] as const))
      const cur = latest.current
      const back = cur.boards.map((b) => { const h = spots.has(b.header.id) ? was.get(b.header.id) : undefined; return h ? placed(b, h) : b })
      const saved = back.filter((b, i) => b !== cur.boards[i] && cur.baseline.get(b.header.id) === boardText(cur.boards[i]!))
      hist.external(back)
      setBaseline((now) => { const n = new Map(now); for (const b of saved) n.set(b.header.id, boardText(b)); return n })
    })
    // `hist.external` and the mutation are stable
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, dropAgent, t])

  const doc: CanvasDocument | null = useMemo(() => (meta ? { index: meta.index, boards: hist.boards, variables: meta.variables, components: meta.components, styles: meta.styles } : null), [meta, hist.boards])

  const saveBoard = async (b: Board, d: CanvasDocument): Promise<void> => {
    const dir = d.index.pages.find((pg) => pg.id === b.header.page)?.dir
    if (!dir || v1.has(b.header.id)) return
    const text = boardText(b)
    await saveM.mutateAsync({ projectId, page: dir, id: b.header.id, text })
    setBaseline((cur) => new Map(cur).set(b.header.id, text))
  }
  const save = async () => {
    if (!doc || !owner || saving) return
    setSaving(true)
    try {
      for (const id of dirty) {
        const b = doc.boards.find((x) => x.header.id === id)
        if (b) await saveBoard(b, doc)
      }
      toast.success(t("structure.designCanvas.saved"))
      // the transitions and bindings go into the screen files of «Схема» (a screen without boards is left alone)
      await syncM.mutateAsync({ projectId }).catch((e: unknown) => { toast.warning(e instanceof Error ? e.message : t("structure.designCanvasLinks.syncFailed")) })
      await Promise.all([utils.design.canvasRev.invalidate(), utils.design.canvasLinkChecks.invalidate(), utils.design.links.invalidate()])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("structure.designCanvas.saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  /** Approves a board as it is (the status is saved with its content) or takes the approval back; owner only, the server refuses anyone else. */
  const approve = async (id: string, on: boolean) => {
    if (!doc || !owner || saving) return
    const cur = doc.boards.find((x) => x.header.id === id)
    if (!cur) return
    if (v1.has(id)) return
    const next: Board = { ...cur, header: { ...cur.header, status: on ? "approved" : "draft" } }
    onEdit(id, next)
    setSaving(true)
    try {
      await saveBoard(next, doc)
      toast.success(t(on ? "structure.designCanvasEditor.approvedToast" : "structure.designCanvasEditor.unapprovedToast"))
      // an approved screen goes to «Вёрстка» with its transitions and bindings
      if (on) await syncM.mutateAsync({ projectId }).catch((e: unknown) => { toast.warning(e instanceof Error ? e.message : t("structure.designCanvasLinks.syncFailed")) })
      await Promise.all([utils.design.canvasRev.invalidate(), utils.design.canvasLinkChecks.invalidate(), utils.design.links.invalidate()])
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("structure.designCanvas.saveFailed"))
    } finally {
      setSaving(false)
    }
  }

  const ask = chatId
    ? async (message: string): Promise<boolean> => {
        try {
          const { sendMessageToChat } = await import("../../../results/use-result-actions")
          const sent = await sendMessageToChat(chatId, message)
          const subChatId = useAgentSubChatStore.getState().activeSubChatId
          const busy = !!subChatId && ["streaming", "submitted"].includes(getSubChatStatus(subChatId))
          if (sent) toast.success(busy ? t("chat.view.replyQueued") : t("structure.designCanvasEditor.askSent"), busy ? { description: t("chat.view.replyQueuedHint") } : undefined); else toast.error(t("structure.designCanvasEditor.askFailed"))
          return sent
        } catch {
          toast.error(t("structure.designCanvasEditor.askFailed"))
          return false
        }
      }
    : undefined

  const pickFile = async (file: File | undefined) => {
    if (!file) return
    try {
      const r = await importM.mutateAsync({ projectId, json: await file.text() })
      toast.success(t("structure.designCanvas.imported", { count: r.boards }))
      await utils.design.canvasRev.invalidate()
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t("structure.designCanvas.importFailed"))
    }
  }

  // the editor fills the section with its own strips and panels: while it is shown the tab lends it the rail and draws nothing over it
  const editorShown = !!doc && !!fontQ.data && doc.boards.length > 0
  const claimHeader = chrome?.claim
  useEffect(() => (editorShown && claimHeader ? claimHeader() : undefined), [editorShown, claimHeader])

  if (!doc || !fontQ.data) {
    return (
      <div className="flex h-full items-center justify-center p-6" data-testid="canvas-loading">
        {loadFailed ? <p className="text-meta text-muted-foreground">{t("structure.designCanvas.loadFailed")}</p> : <p className="flex items-center gap-2 text-meta text-muted-foreground"><Loader2 className="h-3.5 w-3.5 animate-spin" />{t("structure.designCanvas.loading")}</p>}
      </div>
    )
  }
  return (
    <div className="relative h-full min-h-0 min-w-0">
      {doc.boards.length === 0 ? (
        <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-3 p-6 text-center" data-testid="canvas-empty">
          <p className="text-heading font-medium text-foreground">{t("structure.designCanvas.emptyTitle")}</p>
          <p className="max-w-sm text-body text-muted-foreground">{t("structure.designCanvas.emptyHint")}</p>
          {owner ? (
            <label className="flex h-8 cursor-pointer items-center gap-1.5 rounded-md bg-foreground/[0.08] px-3 text-body text-foreground hover:bg-foreground/[0.12]">
              <FileJson className="h-3.5 w-3.5" />
              {t("structure.designCanvas.importJson")}
              <input type="file" accept="application/json,.json" className="hidden" onChange={(e) => void pickFile(e.target.files?.[0])} data-testid="canvas-import" />
            </label>
          ) : null}
        </div>
      ) : (
        <CanvasEditorView onPlace={owner ? onPlace : undefined} sizesKey={projectId} rail={chrome?.rail} railRoom={chrome?.railRoom} tools={tools} rightTaken={rightTaken} onTakeRight={onTakeRight} focus={focusHere} onFocused={dropFocus} doc={doc} media={media} fontCss={fontQ.data.css + (projFonts.data?.css ?? "")} fonts={projFonts.data?.families} readOnly={!owner} dirty={dirty} v1={v1} onEdit={onEdit} onUndo={hist.undo} onRedo={hist.redo} canUndo={hist.canUndo} canRedo={hist.canRedo} onSave={() => void save()} saving={saving} theme={theme} onTheme={setTheme} links={linksProp} onBack={onBack} onAsk={ask} onApprove={owner ? (id, on) => void approve(id, on) : undefined} onAddBoard={owner ? onAddBoard : undefined} agent={agent ? { text: agent.text, onUndo: () => { hist.undo(); setAgent(null) } } : null} />
      )}
      {onBack && doc.boards.length === 0 ? (
        <button type="button" onClick={onBack} className="absolute left-2 top-2 z-20 flex h-7 items-center gap-1 rounded-md bg-background/95 px-2 text-meta text-muted-foreground shadow-sm ring-1 ring-border hover:text-foreground" data-testid="canvas-back">
          <ArrowLeft className="h-3 w-3" />
          {t("structure.designCanvas.back")}
        </button>
      ) : null}
    </div>
  )
}
