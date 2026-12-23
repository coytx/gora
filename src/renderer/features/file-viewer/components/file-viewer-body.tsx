"use client"

import { isWebBuild, shortcutLabel } from "../../../lib/utils/platform"
import Editor, { type Monaco } from "@monaco-editor/react"
import type { editor } from "monaco-editor"
import { useAtom, useAtomValue } from "jotai"
import { useTheme } from "next-themes"
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { AlertCircle, FileWarning, Loader2, Map, MoreHorizontal, WrapText } from "../../../icons/gora"
import { CodeIcon, IconLineNumbers, MarkdownIcon } from "../../../components/ui/icons"
import { Button } from "../../../components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "../../../components/ui/dropdown-menu"
import { ViewerErrorBoundary } from "../../../components/ui/error-boundary"
import { Kbd } from "../../../components/ui/kbd"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip"
import { ChatMarkdownRenderer } from "../../../components/chat-markdown-renderer"
import { preferredEditorAtom } from "../../../lib/atoms"
import { EDITOR_ICONS } from "../../../lib/editor-icons"
import { useResolvedHotkeyDisplay } from "../../../lib/hotkeys"
import { useVSCodeTheme } from "../../../lib/themes"
import { trpc } from "../../../lib/trpc"
import { useT } from "../../../lib/i18n"
import { APP_META } from "../../../../shared/external-apps"
import type { Translate } from "../../../../shared/i18n"
import {
  fileViewerLineNumbersAtom,
  fileViewerMinimapAtom,
  fileViewerWordWrapAtom,
} from "../../agents/atoms"
import { getFileIconByExtension } from "../../agents/mentions/agents-file-mention"
import { CopyButton } from "../../agents/ui/message-action-buttons"
import { getErrorMessage, useFileContent } from "../hooks/use-file-content"
import { getFileName } from "../utils/file-utils"
import { getFileViewerType, getMonacoLanguage } from "../utils/language-map"
import { defaultEditorOptions, getMonacoTheme, registerMonacoTheme } from "./monaco-config"

/**
 * The body of the «Файлы» tab's viewer, taken out of file-viewer-sidebar.tsx, image-viewer.tsx and
 * markdown-viewer.tsx. One header serves all four viewers (code, markdown, image, unsupported). The close
 * button and the sidebar / dialog / fullscreen switch are gone, and so is Esc-to-close: the dock owns closing.
 */
interface FileViewerBodyProps {
  filePath: string
  projectPath: string
  /** Placed before the file name: the ‹ › history buttons and the «← Изменения» link */
  headerStart?: ReactNode
  /** After the header's own actions (the tab's ✕) */
  headerEnd?: ReactNode
}

export function FileViewerBody({ filePath, projectPath, headerStart, headerEnd }: FileViewerBodyProps) {
  const t = useT()
  const viewerType = getFileViewerType(filePath)
  // A crashed viewer resets when the file changes
  return (
    <ViewerErrorBoundary key={filePath} viewerType={viewerType === "code" ? "file" : viewerType}>
      {viewerType === "image" ? (
        <ImageBody filePath={filePath} projectPath={projectPath} headerStart={headerStart} headerEnd={headerEnd} />
      ) : viewerType === "unsupported" ? (
        <div className="flex h-full flex-col bg-background">
          <ViewerHeader filePath={filePath} headerStart={headerStart} headerEnd={headerEnd} />
          <Notice icon={<FileWarning className="size-8 text-muted-foreground" />} title={t("core.fileViewer.cannotShow")} />
        </div>
      ) : viewerType === "markdown" ? (
        <MarkdownBody filePath={filePath} projectPath={projectPath} headerStart={headerStart} headerEnd={headerEnd} />
      ) : (
        <CodeBody filePath={filePath} projectPath={projectPath} headerStart={headerStart} headerEnd={headerEnd} />
      )}
    </ViewerErrorBoundary>
  )
}

function Notice({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-4">
      <div className="flex max-w-[300px] flex-col items-center gap-2 text-center">
        {icon}
        <p className="text-body text-foreground">{title}</p>
        {hint && <p className="text-meta text-muted-foreground">{hint}</p>}
      </div>
    </div>
  )
}

function Loading({ label }: { label: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center">
      <div className="flex items-center gap-2 text-meta text-muted-foreground">
        <Loader2 className="size-4 animate-spin" />
        {label}
      </div>
    </div>
  )
}

const ICON_BUTTON =
  "size-6 flex-shrink-0 rounded-sm p-0 text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"

/** h-8: [headerStart] [icon + file name] ... [open in editor] [markdown source toggle] [copy] [options] */
function ViewerHeader({
  filePath,
  headerStart,
  headerEnd,
  content,
  markdown,
  options,
}: {
  filePath: string
  headerStart?: ReactNode
  headerEnd?: ReactNode
  content?: string | null
  markdown?: { showPreview: boolean; onToggle: () => void }
  options?: boolean
}) {
  const t = useT()
  const Icon = getFileIconByExtension(filePath)
  const preferredEditor = useAtomValue(preferredEditorAtom)
  const editorMeta = APP_META[preferredEditor]
  const openInAppMutation = trpc.external.openInApp.useMutation()
  const openInEditorHotkey = useResolvedHotkeyDisplay("open-file-in-editor")
  const [wordWrap, setWordWrap] = useAtom(fileViewerWordWrapAtom)
  const [minimap, setMinimap] = useAtom(fileViewerMinimapAtom)
  const [lineNumbers, setLineNumbers] = useAtom(fileViewerLineNumbersAtom)

  const handleOpenInEditor = useCallback(() => {
    if (filePath.startsWith("/")) openInAppMutation.mutate({ path: filePath, app: preferredEditor })
  }, [filePath, preferredEditor, openInAppMutation])

  return (
    <div className="flex h-8 flex-shrink-0 items-center gap-1 border-b border-hairline bg-background px-2">
      {headerStart}
      <div className="flex min-w-0 flex-1 items-center gap-2 pl-1">
        {Icon && <Icon className="size-4 flex-shrink-0" />}
        <span className="truncate text-caption text-foreground" title={filePath}>
          {getFileName(filePath)}
        </span>
      </div>
      {!isWebBuild() && <Tooltip delayDuration={500}>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" className={ICON_BUTTON} onClick={handleOpenInEditor} aria-label={t("core.fileViewer.openInEditor", { editor: editorMeta.label })}>
            {EDITOR_ICONS[preferredEditor] ? (
              <img src={EDITOR_ICONS[preferredEditor]} alt="" className="size-4 flex-shrink-0" />
            ) : (
              <CodeIcon className="size-4" />
            )}
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom" showArrow={false}>
          {t("core.fileViewer.openInEditor", { editor: editorMeta.label })}
          {openInEditorHotkey && <Kbd className="normal-case font-sans">{openInEditorHotkey}</Kbd>}
        </TooltipContent>
      </Tooltip>}
      {markdown && content && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className={ICON_BUTTON}
              onClick={markdown.onToggle}
              aria-label={markdown.showPreview ? t("core.fileViewer.showSource") : t("core.fileViewer.showRendered")}
            >
              {markdown.showPreview ? <CodeIcon className="size-4" /> : <MarkdownIcon className="size-4" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom" showArrow={false}>
            {markdown.showPreview ? t("core.fileViewer.source") : t("core.fileViewer.formatted")}
          </TooltipContent>
        </Tooltip>
      )}
      {content && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div>
              <CopyButton text={content} />
            </div>
          </TooltipTrigger>
          <TooltipContent side="bottom" showArrow={false}>
            {t("core.fileViewer.copyContents")}
          </TooltipContent>
        </Tooltip>
      )}
      {options && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className={ICON_BUTTON} aria-label={t("core.fileViewer.viewOptions")}>
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuCheckboxItem checked={wordWrap} onCheckedChange={() => setWordWrap(!wordWrap)}>
              <WrapText className="mr-2 size-4" />
              {t("core.fileViewer.wordWrap")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={minimap} onCheckedChange={() => setMinimap(!minimap)}>
              <Map className="mr-2 size-4" />
              {t("core.fileViewer.minimap")}
            </DropdownMenuCheckboxItem>
            <DropdownMenuCheckboxItem checked={lineNumbers} onCheckedChange={() => setLineNumbers(!lineNumbers)}>
              <IconLineNumbers className="mr-2 size-4" />
              {t("core.fileViewer.lineNumbers")}
            </DropdownMenuCheckboxItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {headerEnd}
    </div>
  )
}

function ImageBody({ filePath, projectPath, headerStart, headerEnd }: FileViewerBodyProps) {
  const t = useT()
  const absolutePath = useMemo(
    () => (filePath.startsWith("/") ? filePath : `${projectPath}/${filePath}`),
    [filePath, projectPath],
  )
  const { data, isLoading, error } = trpc.files.readBinaryFile.useQuery({ filePath: absolutePath }, { staleTime: 60000 })

  return (
    <div className="flex h-full flex-col bg-background">
      <ViewerHeader filePath={absolutePath} headerStart={headerStart} headerEnd={headerEnd} />
      <div className="flex min-h-0 flex-1 items-center justify-center bg-muted/20 p-4">
        {isLoading && <Loading label={t("core.fileViewer.loadingImage")} />}
        {error && <Notice icon={<AlertCircle className="size-8 text-muted-foreground" />} title={t("core.fileViewer.imageLoadFailed")} />}
        {data && !data.ok && (
          <Notice
            icon={<AlertCircle className="size-8 text-muted-foreground" />}
            title={data.reason === "too-large" ? t("core.fileViewer.imageTooLarge") : t("core.fileViewer.imageNotFound")}
            hint={data.reason === "too-large" ? t("core.fileViewer.imageTooLargeHint") : t("core.fileViewer.imageNotFoundHint")}
          />
        )}
        {data?.ok && (
          <img
            src={`data:${data.mimeType};base64,${data.data}`}
            alt={getFileName(filePath)}
            className="max-h-full max-w-full rounded-sm object-contain"
          />
        )}
      </div>
    </div>
  )
}

function MarkdownBody({ filePath, projectPath, headerStart, headerEnd }: FileViewerBodyProps) {
  const t = useT()
  const { resolvedTheme } = useTheme()
  const monacoTheme = getMonacoTheme(resolvedTheme || "dark")
  const [showPreview, setShowPreview] = useState(true)
  const [wordWrap] = useAtom(fileViewerWordWrapAtom)
  const { content, isLoading, error } = useFileContent(projectPath, filePath)
  const absolutePath = filePath.startsWith("/") ? filePath : `${projectPath}/${filePath}`
  const editorOptions = useMemo(
    () => ({ ...defaultEditorOptions, wordWrap: wordWrap ? ("on" as const) : ("off" as const) }),
    [wordWrap],
  )
  const toggle = useCallback(() => setShowPreview((prev) => !prev), [])
  const markdown = { showPreview, onToggle: toggle }

  return (
    <div className="flex h-full flex-col bg-background">
      <ViewerHeader filePath={absolutePath} headerStart={headerStart} headerEnd={headerEnd} content={content} markdown={markdown} />
      {isLoading ? (
        <Loading label={t("core.fileViewer.loadingFile")} />
      ) : error ? (
        <Notice icon={<AlertCircle className="size-8 text-muted-foreground" />} title={fileErrorText(t, error)} />
      ) : (
        <div className="allow-text-selection min-h-0 flex-1 overflow-hidden" data-file-viewer-path={filePath}>
          {showPreview ? (
            <div className="h-full overflow-auto p-4">
              <ChatMarkdownRenderer content={content ?? ""} size="md" />
            </div>
          ) : (
            <Editor
              height="100%"
              language="markdown"
              value={content ?? ""}
              theme={monacoTheme}
              options={editorOptions}
              loading={<Loading label={t("core.fileViewer.openingEditor")} />}
            />
          )}
        </div>
      )}
    </div>
  )
}

/** The reasons useFileContent reports, in the interface language. */
function fileErrorText(t: Translate, error: Parameters<typeof getErrorMessage>[0]): string {
  switch (error) {
    case "not-found":
      return t("core.fileViewer.errors.notFound")
    case "too-large":
      return t("core.fileViewer.errors.tooLarge")
    case "binary":
      return t("core.fileViewer.errors.binary")
    default:
      return t("core.fileViewer.errors.loadFailed")
  }
}

/**
 * Context menu of the code viewer (a menu, so it may sit above the dock)
 */
function EditorContextMenu({
  position,
  onClose,
  onEditorAction,
  onCopy,
  onFind,
  onAddToContext,
  hasSelection,
}: {
  position: { x: number; y: number }
  onClose: () => void
  onEditorAction: (actionId: string) => void
  onCopy: () => void
  onFind: () => void
  onAddToContext: () => void
  hasSelection: boolean
}) {
  const t = useT()
  const menuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        onClose()
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose()
    }
    window.addEventListener("mousedown", handleClickOutside)
    window.addEventListener("keydown", handleEsc, true)
    return () => {
      window.removeEventListener("mousedown", handleClickOutside)
      window.removeEventListener("keydown", handleEsc, true)
    }
  }, [onClose])

  // Adjust position so menu doesn't overflow viewport
  const [adjustedPos, setAdjustedPos] = useState(position)
  useEffect(() => {
    if (!menuRef.current) return
    const rect = menuRef.current.getBoundingClientRect()
    const x = position.x + rect.width > window.innerWidth ? window.innerWidth - rect.width - 4 : position.x
    const y = position.y + rect.height > window.innerHeight ? window.innerHeight - rect.height - 4 : position.y
    setAdjustedPos({ x, y })
  }, [position])

  const itemClass =
    "flex items-center gap-2 min-h-[32px] py-1 px-2 mx-1 rounded-md text-body cursor-default select-none outline-none transition-colors hover:bg-popover-foreground/10"
  const disabledItemClass =
    "flex items-center gap-2 min-h-[32px] py-1 px-2 mx-1 rounded-md text-body cursor-default select-none outline-none opacity-50 pointer-events-none"
  const shortcutClass = "ml-auto text-meta tracking-widest text-muted-foreground/60"
  const separatorClass = "my-1 h-px bg-border mx-1"

  const handleAction = (fn: () => void) => {
    fn()
    onClose()
  }

  const handleEditorAction = (actionId: string) => {
    onEditorAction(actionId)
    onClose()
  }

  return (
    <div
      ref={menuRef}
      className="fixed z-50 min-w-[200px] py-1 rounded-lg border border-[hsl(var(--popover-border))] bg-popover text-body text-popover-foreground shadow-float"
      style={{ left: adjustedPos.x, top: adjustedPos.y }}
    >
      <div className={itemClass} onClick={() => handleEditorAction("editor.action.revealDefinition")}>
        {t("core.fileViewer.menu.goToDefinition")}
        <span className={shortcutClass}>{shortcutLabel("⌘F12")}</span>
      </div>
      <div className={itemClass} onClick={() => handleEditorAction("editor.action.goToReferences")}>
        {t("core.fileViewer.menu.goToReferences")}
        <span className={shortcutClass}>{shortcutLabel("⇧F12")}</span>
      </div>
      <div className={itemClass} onClick={() => handleEditorAction("editor.action.goToSymbol")}>
        {t("core.fileViewer.menu.goToSymbol")}
        <span className={shortcutClass}>{shortcutLabel("⇧⌘O")}</span>
      </div>
      <div className={separatorClass} />
      <div className={itemClass} onClick={() => handleAction(onFind)}>
        {t("core.fileViewer.menu.find")}
        <span className={shortcutClass}>{shortcutLabel("⌘F")}</span>
      </div>
      <div className={separatorClass} />
      <div className={hasSelection ? itemClass : disabledItemClass} onClick={hasSelection ? () => handleAction(onAddToContext) : undefined}>
        {t("core.fileViewer.menu.addToContext")}
      </div>
      <div className={separatorClass} />
      <div className={itemClass} onClick={() => handleAction(onCopy)}>
        {t("common.copy")}
        <span className={shortcutClass}>{shortcutLabel("⌘C")}</span>
      </div>
      <div className={separatorClass} />
      <div className={itemClass} onClick={() => handleEditorAction("editor.action.quickCommand")}>
        {t("core.fileViewer.menu.commandPalette")}
        <span className={shortcutClass}>{shortcutLabel("F1")}</span>
      </div>
    </div>
  )
}

function CodeBody({ filePath, projectPath, headerStart, headerEnd }: FileViewerBodyProps) {
  const t = useT()
  const language = getMonacoLanguage(filePath)
  const { resolvedTheme } = useTheme()
  const { currentTheme } = useVSCodeTheme()
  const fallbackTheme = getMonacoTheme(resolvedTheme || "dark")

  const [wordWrap] = useAtom(fileViewerWordWrapAtom)
  const [minimap] = useAtom(fileViewerMinimapAtom)
  const [lineNumbers] = useAtom(fileViewerLineNumbersAtom)

  const preferredEditor = useAtomValue(preferredEditorAtom)
  const openInAppMutation = trpc.external.openInApp.useMutation()

  const monacoRef = useRef<Monaco | null>(null)
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null)
  const [hasSelection, setHasSelection] = useState(false)

  // ⌘⇧O opens the current file in the external editor
  useEffect(() => {
    if (isWebBuild()) return
    const handler = () => {
      if (filePath.startsWith("/")) openInAppMutation.mutate({ path: filePath, app: preferredEditor })
    }
    window.addEventListener("open-file-in-editor", handler)
    return () => window.removeEventListener("open-file-in-editor", handler)
  }, [filePath, preferredEditor, openInAppMutation])

  // The owner's theme if there is one, otherwise the app's
  const monacoTheme = useMemo(() => {
    if (currentTheme && monacoRef.current) return registerMonacoTheme(monacoRef.current, currentTheme)
    return fallbackTheme
  }, [currentTheme, fallbackTheme])

  useEffect(() => {
    if (currentTheme && monacoRef.current) {
      monacoRef.current.editor.setTheme(registerMonacoTheme(monacoRef.current, currentTheme))
    }
  }, [currentTheme])

  const { content, isLoading, error } = useFileContent(projectPath, filePath)

  // A menu of our own over Monaco's: Escape closes only this menu (Monaco keeps its own find widget)
  useEffect(() => {
    if (!contextMenu) return
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setContextMenu(null)
    }
    window.addEventListener("keydown", handleKeyDown)
    return () => window.removeEventListener("keydown", handleKeyDown)
  }, [contextMenu])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return

    const isInsideContainerRect = (x: number, y: number) => {
      const rect = container.getBoundingClientRect()
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    }
    // Monaco's own widgets (find, hover) keep their native right click
    const isMonacoUIElement = (target: HTMLElement) => !!target.closest?.(".editor-widget, .monaco-hover, .monaco-menu")

    const handleContextMenu = (e: MouseEvent) => {
      if (isMonacoUIElement(e.target as HTMLElement)) return
      e.preventDefault()
      e.stopPropagation()
      setContextMenu({ x: e.clientX, y: e.clientY })
    }
    // Monaco renders some overlays outside the container
    const handleWindowContextMenu = (e: MouseEvent) => {
      if (isMonacoUIElement(e.target as HTMLElement)) return
      if (!container.contains(e.target as Node) && isInsideContainerRect(e.clientX, e.clientY)) {
        e.preventDefault()
        e.stopPropagation()
        setContextMenu({ x: e.clientX, y: e.clientY })
      }
    }

    container.addEventListener("contextmenu", handleContextMenu)
    window.addEventListener("contextmenu", handleWindowContextMenu, true)
    return () => {
      container.removeEventListener("contextmenu", handleContextMenu)
      window.removeEventListener("contextmenu", handleWindowContextMenu, true)
    }
  }, [])

  const handleEditorMount = useCallback(
    (monacoEditor: editor.IStandaloneCodeEditor, monacoInstance: Monaco) => {
      editorRef.current = monacoEditor
      monacoRef.current = monacoInstance
      if (currentTheme) monacoInstance.editor.setTheme(registerMonacoTheme(monacoInstance, currentTheme))

      // Monaco puts title tooltips back on the find widget buttons; strip them as they appear
      const editorContainer = monacoEditor.getDomNode()?.closest(".monaco-editor")
      if (editorContainer) {
        const obs = new MutationObserver(() => {
          editorContainer.querySelector(".find-widget")?.querySelectorAll("[title]").forEach((el) => el.removeAttribute("title"))
        })
        obs.observe(editorContainer, { childList: true, subtree: true, attributes: true, attributeFilter: ["title", "class"] })
      }

      monacoEditor.onDidChangeCursorSelection(() => {
        const selection = monacoEditor.getSelection()
        const hasText = !!(selection && !selection.isEmpty() && monacoEditor.getModel()?.getValueInRange(selection)?.trim())
        setHasSelection(hasText)
      })
    },
    [currentTheme],
  )

  const handleCopy = useCallback(() => {
    const ed = editorRef.current
    const selection = ed?.getSelection()
    if (ed && selection && !selection.isEmpty()) {
      navigator.clipboard.writeText(ed.getModel()?.getValueInRange(selection) || "")
      return
    }
    if (content) navigator.clipboard.writeText(content)
  }, [content])

  const handleFind = useCallback(() => {
    const ed = editorRef.current
    if (ed) {
      ed.focus()
      ed.trigger("contextmenu", "actions.find", null)
    }
  }, [])

  const handleAddToContext = useCallback(() => {
    const ed = editorRef.current
    const selection = ed?.getSelection()
    if (!ed || !selection || selection.isEmpty()) return
    const text = ed.getModel()?.getValueInRange(selection)?.trim()
    if (!text) return
    // active-chat listens for this and adds the text to the composer context
    window.dispatchEvent(
      new CustomEvent("file-viewer-add-to-context", { detail: { text, source: { type: "file-viewer", filePath } } }),
    )
  }, [filePath])

  const handleEditorAction = useCallback((actionId: string) => {
    const ed = editorRef.current
    if (ed) {
      ed.focus()
      ed.trigger("contextmenu", actionId, null)
    }
  }, [])

  const editorOptions = useMemo(
    () => ({
      ...defaultEditorOptions,
      wordWrap: wordWrap ? ("on" as const) : ("off" as const),
      minimap: { enabled: minimap },
      lineNumbers: lineNumbers ? ("on" as const) : ("off" as const),
    }),
    [wordWrap, minimap, lineNumbers],
  )

  if (isLoading || error) {
    return (
      <div className="flex h-full flex-col bg-background">
        <ViewerHeader filePath={filePath} headerStart={headerStart} headerEnd={headerEnd} options />
        {isLoading ? (
          <Loading label={t("core.fileViewer.loadingFile")} />
        ) : (
          <Notice icon={<AlertCircle className="size-8 text-muted-foreground" />} title={fileErrorText(t, error!)} />
        )}
      </div>
    )
  }

  return (
    <div className="flex h-full flex-col bg-background">
      <style>{`
        /* Fix: Monaco hover tooltip overlaps find widget buttons causing flicker.
           Hide all Monaco hover tooltips in file viewer — we don't need type hovers in read-only mode. */
        .monaco-hover {
          display: none !important;
        }

        /* Restyle Monaco find widget to match app's search bar */
        .monaco-editor .find-widget {
          background: hsl(var(--popover)) !important;
          border: 1px solid hsl(var(--border)) !important;
          border-radius: 12px !important;
          box-shadow: var(--shadow-float) !important;
          padding: 4px 8px !important;
          top: 16px !important;
          right: 12px !important;
          max-width: calc(100% - 24px) !important;
          min-width: 420px !important;
          width: auto !important;
          height: auto !important;
          overflow: visible !important;
          display: flex !important;
          align-items: center !important;
          gap: 4px !important;
        }

        /* Hide the replace toggle button (read-only editor) */
        .monaco-editor .find-widget .button.toggle {
          display: none !important;
        }

        /* Hide replace section entirely */
        .monaco-editor .find-widget .replace-part {
          display: none !important;
        }

        /* Hide the resize sash */
        .monaco-editor .find-widget .monaco-sash {
          display: none !important;
        }

        /* Find part — flex layout */
        .monaco-editor .find-widget .find-part {
          display: flex !important;
          align-items: center !important;
          gap: 4px !important;
          flex: 1 !important;
          margin: 0 !important;
        }

        /* Monaco findInput container — override absolute positioning of controls */
        .monaco-editor .find-widget .find-part > .monaco-findInput {
          flex: 1 !important;
          display: flex !important;
          align-items: center !important;
          position: relative !important;
        }
        .monaco-editor .find-widget .find-part > .monaco-findInput > .controls {
          position: static !important;
          top: auto !important;
          right: auto !important;
        }
        .monaco-editor .find-widget .find-part > .monaco-findInput > .monaco-scrollable-element {
          flex: 1 !important;
        }

        /* Input wrapper */
        .monaco-editor .find-widget .monaco-inputbox {
          background: transparent !important;
          border: none !important;
          border-radius: 6px !important;
          font-size: 13px !important;
          overflow: hidden !important;
          outline: none !important;
        }
        .monaco-editor .find-widget .monaco-inputbox.synthetic-focus {
          outline: none !important;
        }
        .monaco-editor .find-widget .monaco-inputbox .input {
          color: hsl(var(--foreground)) !important;
          background-color: transparent !important;
          font-size: 13px !important;
          padding: 4px 8px !important;
          border: none !important;
          line-height: normal !important;
          display: flex !important;
          align-items: center !important;
        }
        .monaco-editor .find-widget .monaco-inputbox .input::placeholder {
          color: hsl(var(--muted-foreground) / 0.6) !important;
        }

        /* Toggle buttons (Aa, ab, .*) */
        .monaco-editor .find-widget .controls {
          display: flex !important;
          align-items: center !important;
          gap: 4px !important;
        }
        .monaco-editor .find-widget .monaco-custom-toggle {
          border-radius: 6px !important;
          width: 24px !important;
          height: 24px !important;
          color: hsl(var(--muted-foreground)) !important;
          font: normal normal normal 16px/24px codicon !important;
          text-align: center !important;
        }
        .monaco-editor .find-widget .monaco-custom-toggle:hover {
          background: hsl(var(--muted)) !important;
          color: hsl(var(--foreground)) !important;
        }
        .monaco-editor .find-widget .monaco-custom-toggle[aria-checked="true"],
        .monaco-editor .find-widget .monaco-custom-toggle.checked {
          color: hsl(var(--foreground)) !important;
          background: hsl(var(--muted)) !important;
          border-color: transparent !important;
        }

        /* Find actions (count + nav buttons) */
        .monaco-editor .find-widget .find-actions {
          display: flex !important;
          align-items: center !important;
          gap: 4px !important;
        }

        /* Match count text */
        .monaco-editor .find-widget .matchesCount {
          color: hsl(var(--muted-foreground)) !important;
          font-size: 12px !important;
          min-width: auto !important;
          padding: 0 8px !important;
          line-height: 24px !important;
          display: flex !important;
          align-items: center !important;
        }

        /* Navigation & close buttons */
        .monaco-editor .find-widget .button {
          width: 24px !important;
          height: 24px !important;
          border-radius: 6px !important;
          color: hsl(var(--muted-foreground)) !important;
          display: flex !important;
          align-items: center !important;
          justify-content: center !important;
        }
        .monaco-editor .find-widget .button:hover:not(.disabled) {
          background: hsl(var(--muted)) !important;
          color: hsl(var(--foreground)) !important;
        }
        .monaco-editor .find-widget .button.disabled {
          opacity: 0.4 !important;
          cursor: default !important;
        }

        /* Close button — sits as direct child of .find-widget */
        .monaco-editor .find-widget > .codicon-widget-close {
          position: static !important;
          flex-shrink: 0 !important;
        }

        /* Selection toggle in find actions — hide */
        .monaco-editor .find-widget .find-actions .codicon-find-selection {
          display: none !important;
        }
      `}</style>
      <ViewerHeader filePath={filePath} headerStart={headerStart} headerEnd={headerEnd} content={content} options />
      <div ref={containerRef} className="allow-text-selection min-h-0 flex-1" data-file-viewer-path={filePath}>
        <Editor
          height="100%"
          language={language}
          value={content || ""}
          theme={monacoTheme}
          options={editorOptions}
          loading={<Loading label={t("core.fileViewer.openingEditor")} />}
          onMount={handleEditorMount}
        />
      </div>
      {contextMenu && (
        <EditorContextMenu
          position={contextMenu}
          onClose={() => setContextMenu(null)}
          onEditorAction={handleEditorAction}
          onCopy={handleCopy}
          onFind={handleFind}
          onAddToContext={handleAddToContext}
          hasSelection={hasSelection}
        />
      )}
    </div>
  )
}
