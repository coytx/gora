"use client"

import { useEffect, useRef, useState } from "react"
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete"
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands"
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language"
import { highlightSelectionMatches, openSearchPanel, search, searchKeymap } from "@codemirror/search"
import { Compartment, EditorState } from "@codemirror/state"
import { drawSelection, EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view"
import { tags } from "@lezer/highlight"
import { toast } from "sonner"
import { ArrowLeft, Check, Search, WrapText } from "../../icons/gora"
import { Button } from "../../components/ui/button"
import { translate, useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { formatSize, MAX_EDIT_BYTES } from "./files-format"
import { languageExtension, languageOf } from "./files-languages"
import { NoteSaver, type SaverStatus } from "./note-saver"

const statusLabel = (status: SaverStatus) => translate(`files.editor.status.${status}`)

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "hsl(var(--foreground))", fontSize: "13px" },
  ".cm-scroller": { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", lineHeight: "1.55" },
  ".cm-content": { caretColor: "hsl(var(--foreground))", padding: "8px 0 96px" },
  "&.cm-focused": { outline: "none" },
  ".cm-cursor": { borderLeftColor: "hsl(var(--foreground))" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "hsl(var(--primary) / .2) !important" },
  ".cm-gutters": { backgroundColor: "transparent", color: "hsl(var(--muted-foreground))", border: "none", paddingLeft: "8px" },
  ".cm-activeLine": { backgroundColor: "hsl(var(--foreground) / .03)" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "hsl(var(--foreground))" },
  ".cm-panels, .cm-tooltip": { backgroundColor: "hsl(var(--popover))", color: "hsl(var(--popover-foreground))", borderColor: "hsl(var(--border))" },
  ".cm-panels-bottom": { borderTop: "1px solid hsl(var(--foreground) / .08)" },
  ".cm-searchMatch": { backgroundColor: "hsl(var(--warning) / .25)" },
  ".cm-foldGutter span": { color: "hsl(var(--muted-foreground))" },
})

/** One accent for structure (keywords); strings, numbers and comments in quiet semantic tones. */
const highlighting = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.keyword, tags.controlKeyword, tags.moduleKeyword, tags.definitionKeyword, tags.operatorKeyword], color: "hsl(var(--primary))" },
  { tag: [tags.string, tags.special(tags.string), tags.regexp, tags.inserted], color: "hsl(var(--positive))" },
  { tag: [tags.number, tags.bool, tags.atom, tags.null], color: "hsl(var(--warning))" },
  { tag: [tags.comment, tags.lineComment, tags.blockComment, tags.meta, tags.processingInstruction], color: "hsl(var(--muted-foreground))" },
  { tag: [tags.propertyName, tags.attributeName, tags.labelName], color: "hsl(var(--text-secondary))" },
  { tag: [tags.typeName, tags.className, tags.tagName, tags.heading], color: "hsl(var(--foreground))", fontWeight: "500" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "hsl(var(--foreground))" },
  { tag: [tags.special(tags.variableName)], color: "hsl(var(--primary))" },
  { tag: tags.deleted, color: "hsl(var(--negative))" },
  { tag: tags.invalid, color: "hsl(var(--negative))" },
]))
/** CodeMirror's search panel and fold labels: its English phrases mapped to the interface language. */
const PHRASES: Array<[string, string]> = [
  ["Find", "files.editor.phrases.find"],
  ["Replace", "files.editor.phrases.replaceTitle"],
  ["next", "files.editor.phrases.next"],
  ["previous", "files.editor.phrases.previous"],
  ["all", "files.editor.phrases.all"],
  ["match case", "files.editor.phrases.matchCase"],
  ["regexp", "files.editor.phrases.regexp"],
  ["by word", "files.editor.phrases.byWord"],
  ["replace", "files.editor.phrases.replaceLower"],
  ["replace all", "files.editor.phrases.replaceAll"],
  ["close", "files.editor.phrases.close"],
  ["current match", "files.editor.phrases.currentMatch"],
  ["replaced $ matches", "files.editor.phrases.replaced"],
  ["No matches found", "files.editor.phrases.noMatches"],
  ["Fold line", "files.editor.phrases.foldLine"],
  ["Unfold line", "files.editor.phrases.unfoldLine"],
  ["Go to line", "files.editor.phrases.goToLine"],
  ["go", "files.editor.phrases.go"],
  ["to", "files.editor.phrases.to"],
]
const phrases = () => EditorState.phrases.of(Object.fromEntries(PHRASES.map(([phrase, key]) => [phrase, translate(key)])))

const readWrap = () => { try { return localStorage.getItem("files:wrap") !== "0" } catch { return true } }

/** The editor inside a project's dock: the dock owns the header, so the owner's toggles come in as props. */
export interface EmbeddedEditorOptions { wrap: boolean; autosave: boolean; tabSize: number; onStatus?: (status: SaverStatus) => void }

/** Any text or code file (≤ 4 MiB): syntax colours, search, autosave with conflict handling. */
export function FilesCodeEditor({ path, onClose, embedded }: { path: string; onClose: () => void; embedded?: EmbeddedEditorOptions }) {
  const t = useT()
  const utils = trpc.useUtils()
  const file = trpc.fileManager.readText.useQuery({ path, maxBytes: MAX_EDIT_BYTES }, { staleTime: Infinity, refetchOnWindowFocus: false, gcTime: 0 })
  const writeText = trpc.fileManager.writeText.useMutation()
  const [status, setStatus] = useState<SaverStatus>("saved")
  const [conflict, setConflict] = useState<{ text: string; revision: string } | null>(null)
  const [wrapState, setWrap] = useState(readWrap)
  const wrap = embedded ? embedded.wrap : wrapState
  const tabSize = embedded?.tabSize ?? 4
  const autosave = embedded ? embedded.autosave : true
  const autosaveRef = useRef(autosave)
  autosaveRef.current = autosave
  const tabSlot = useRef(new Compartment())
  const host = useRef<HTMLDivElement>(null)
  const view = useRef<EditorView | null>(null)
  const saver = useRef<NoteSaver | null>(null)
  const wrapSlot = useRef(new Compartment())
  const languageSlot = useRef(new Compartment())
  /** Set while their version replaces the text: that is not an edit to save. */
  const applying = useRef(false)
  /** Autosave is off and there are edits ⌘S has not saved. */
  const unsaved = useRef(false)
  const name = path.split("/").pop() ?? path
  const language = languageOf(name)
  const editable = Boolean(file.data && !file.data.binary && !file.data.truncated && file.data.revision)

  useEffect(() => {
    const data = file.data
    if (!data || !host.current || view.current) return
    const crlf = data.text.includes("\r\n")
    if (editable) {
      saver.current = new NoteSaver(
        data.revision!,
        async (body, baseRevision) => writeText.mutateAsync({ path, text: body, baseRevision }),
        async (next, detail) => {
          setStatus(next)
          if (next === "conflict") {
            const theirs = await utils.fileManager.readText.fetch({ path, maxBytes: MAX_EDIT_BYTES }, { staleTime: 0 })
            if (theirs.revision) setConflict({ text: theirs.text, revision: theirs.revision })
          } else if (next === "error") {
            toast.error(detail?.error instanceof Error ? detail.error.message : translate("files.editor.fileNotSaved"))
          } else if (next === "saved") {
            void utils.fileManager.list.invalidate()
            void utils.fileManager.versions.invalidate({ path })
          }
        },
        1200,
      )
    }
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: data.text,
        extensions: [
          ...(crlf ? [EditorState.lineSeparator.of("\r\n")] : []),
          lineNumbers(), highlightActiveLineGutter(), foldGutter(), drawSelection(), highlightActiveLine(), history(), indentOnInput(), bracketMatching(),
          closeBrackets(), autocompletion({ activateOnTyping: false }), highlightSelectionMatches(), search({ top: false }),
          keymap.of([
            { key: "Mod-s", preventDefault: true, run: () => { const s = saver.current; if (s) { s.change(editor.state.doc.toString()); void s.flush() } return true } },
            ...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab,
          ]),
          EditorState.readOnly.of(!editable), EditorView.editable.of(editable),
          wrapSlot.current.of(wrap ? EditorView.lineWrapping : []), languageSlot.current.of([]),
          tabSlot.current.of([EditorState.tabSize.of(tabSize), indentUnit.of(" ".repeat(tabSize))]),
          theme, highlighting, phrases(),
          EditorView.updateListener.of((update) => {
            if (!update.docChanged || applying.current) return
            // Autosave off: the text waits for ⌘S (the saver is told only then); the dock shows it as unsaved.
            if (autosaveRef.current) saver.current?.change(update.state.doc.toString())
            else { unsaved.current = true; setStatus("dirty") }
          }),
        ],
      }),
    })
    view.current = editor
    editor.focus()
    let cancelled = false
    void languageExtension(language.id).then((extension) => {
      if (!cancelled && extension && view.current === editor) editor.dispatch({ effects: languageSlot.current.reconfigure(extension) })
    }).catch(() => { /* plain text */ })
    return () => { cancelled = true }
  }, [file.data])

  // Save on close/unmount: never lose the last keystrokes.
  useEffect(() => () => {
    const s = saver.current
    if (s && !unsaved.current) void s.flush().finally(() => s.dispose())
    else s?.dispose()
    view.current?.destroy()
    view.current = null
  }, [])

  useEffect(() => { view.current?.dispatch({ effects: wrapSlot.current.reconfigure(wrap ? EditorView.lineWrapping : []) }) }, [wrap])
  useEffect(() => { view.current?.dispatch({ effects: tabSlot.current.reconfigure([EditorState.tabSize.of(tabSize), indentUnit.of(" ".repeat(tabSize))]) }) }, [tabSize])
  // Autosave turned back on: what waited is saved now.
  useEffect(() => { if (autosave && unsaved.current) { unsaved.current = false; saver.current?.change(view.current?.state.doc.toString() ?? ""); } }, [autosave])
  useEffect(() => { embedded?.onStatus?.(status) }, [status])
  const toggleWrap = () => {
    const next = !wrap
    setWrap(next)
    try { localStorage.setItem("files:wrap", next ? "1" : "0") } catch { /* per-viewer convenience */ }
    view.current?.dispatch({ effects: wrapSlot.current.reconfigure(next ? EditorView.lineWrapping : []) })
  }
  const replaceDoc = (text: string) => {
    const editor = view.current
    if (!editor) return
    applying.current = true
    try { editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: text } }) } finally { applying.current = false }
  }
  const close = () => { if (!unsaved.current) void saver.current?.flush(); onClose() }

  if (file.error) return (
    <div className="files-note"><div className="files-empty"><p className="files-empty-title">{t("files.editor.openFailed")}</p><p className="files-muted">{file.error.message}</p><Button size="sm" variant="outline" onClick={onClose}>{t("common.back")}</Button></div></div>
  )

  return (
    <div className="files-note">
      {!embedded && <div className="files-note-head">
        <button type="button" className="files-icon-btn" aria-label={t("files.editor.back")} onClick={close}><ArrowLeft className="h-4 w-4" /></button>
        <span className="files-note-title" title={path}>{name}</span>
        <span className="text-meta text-muted-foreground">{language.label}</span>
        <span className="flex-1" />
        {file.data && !editable && (
          <span className="files-note-status">{file.data.binary ? t("files.editor.binaryReadOnly") : file.data.truncated ? t("files.editor.truncated", { size: formatSize(MAX_EDIT_BYTES) }) : t("files.editor.readOnly")}</span>
        )}
        {editable && (
          <span className={status === "error" || status === "conflict" ? "files-note-status is-alert" : "files-note-status"} aria-live="polite">
            {status === "saved" && <Check className="h-4 w-4" />}{statusLabel(status)}
          </span>
        )}
        <button type="button" className="files-icon-btn" aria-label={t("files.editor.find")} title={t("files.editor.findShortcut")} onClick={() => view.current && openSearchPanel(view.current)}><Search className="h-4 w-4" /></button>
        <button type="button" className={wrap ? "files-icon-btn is-on" : "files-icon-btn"} aria-pressed={wrap} aria-label={t("files.editor.wrap")} title={t("files.editor.wrap")} onClick={toggleWrap}><WrapText className="h-4 w-4" /></button>
      </div>}
      {conflict && (
        <div className="files-note-conflict" role="alert">
          <span><b>{t("files.editor.conflictTitle")}</b> {t("files.editor.conflictHint")}</span>
          <span className="flex-1" />
          <Button size="sm" variant="outline" onClick={() => { saver.current?.takeTheirs(conflict.revision); replaceDoc(conflict.text); setStatus("saved"); setConflict(null) }}>{t("files.editor.takeTheirs")}</Button>
          <Button size="sm" onClick={() => { const mine = view.current?.state.doc.toString() ?? ""; setConflict(null); void saver.current?.keepMine(mine, conflict.revision) }}>{t("files.editor.keepMine")}</Button>
        </div>
      )}
      <div className="files-code-body">
        {file.isLoading && <p className="files-muted p-6">{t("common.loading")}</p>}
        <div ref={host} className="files-code-host" />
      </div>
    </div>
  )
}
