"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useAtom } from "jotai"
import { toast } from "sonner"
import { FileVideo, Image, Plug, Star, Studio } from "../../icons/gora"
import { StudioAudioIcon, StudioTranscriptIcon } from "../../icons/gora/studio-audio"
import { IconAction } from "../../components/ui/icon-action"
import { useConfirm } from "../../components/ui/confirm-dialog"
import { useT } from "../../lib/i18n"
import { trpc } from "../../lib/trpc"
import { STUDIO_KINDS, STUDIO_LIMITS, type StudioAudioKind, type StudioGeneration, type StudioKind, type StudioModel } from "../../../shared/studio"
import { DashboardHeader } from "../dashboard/dashboard-header"
import { IconSwitch } from "./studio-controls"
import { StudioConnections, StudioConnectionsDialog } from "./studio-connections"
import { StudioForm } from "./studio-form"
import { StudioGallery } from "./studio-gallery"
import { StudioViewer } from "./studio-viewer"
import { useStudioAudioUpload } from "./studio-audio-upload"
import { studioConnectionsRequestAtom } from "./studio-state"
import {
  buildGenerateInput,
  downloadName,
  failureText,
  EMPTY_STUDIO_FORM,
  formatUsd,
  formFromGeneration,
  galleryTiles,
  generateBlocker,
  generationModelKey,
  imageModelForImage,
  retryInput,
  isOpenableTile,
  isStudioInputMime,
  isStudioKind,
  mergeGenerations,
  modelKey,
  pickModel,
  providerName,
  speechFormFromTranscript,
  transcribeFormFrom,
  videoModelForImage,
  type StudioEngineStates,
  type StudioFormState,
  type StudioTile,
} from "./studio-model"
import "./studio.css"
import "./studio-audio.css"

const PAGE_SIZE = 40
const POLL_ACTIVE_MS = 2_000
const POLL_IDLE_MS = 30_000

/** What this device remembers between visits: the last kind and the last model of each kind. Nothing else. */
const remembered = {
  get(key: string): string | null { try { return window.localStorage.getItem(`studio:${key}`) } catch { return null } },
  set(key: string, value: string) { try { window.localStorage.setItem(`studio:${key}`, value) } catch { /* private window: nothing to remember */ } },
}

type Draft = StudioFormState & { modelKey: string | null }
/** Sound keeps a model per kind of sound (speech, music, effects); the others one per kind. */
const modelMemory = (kind: StudioKind, audioKind: StudioAudioKind) => (kind === "audio" ? `model:audio:${audioKind}` : `model:${kind}`)
const isAudioKind = (value: unknown): value is StudioAudioKind => value === "speech" || value === "music" || value === "sfx"
const emptyDraft = (kind: StudioKind): Draft => {
  const saved = remembered.get("audioKind")
  const audioKind = kind === "audio" && isAudioKind(saved) ? saved : EMPTY_STUDIO_FORM.audioKind
  return { ...EMPTY_STUDIO_FORM, audioKind, modelKey: remembered.get(modelMemory(kind, audioKind)) }
}

const readBase64 = (file: File): Promise<string> => new Promise((resolve, reject) => {
  const reader = new FileReader()
  reader.onerror = () => reject(reader.error ?? new Error("read failed"))
  reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "")
  reader.readAsDataURL(file)
})

interface OlderPages { scope: string; items: StudioGeneration[]; nextBefore: number | null | undefined; loading: boolean; failed?: boolean }

/**
 * The gallery's data: the first page is polled (every 2 s while a job runs, else every 30 s), older pages are loaded on
 * scroll and kept beside it, so a poll never throws away what the owner scrolled to.
 */
function useStudioGallery(kind: StudioKind, favorites: boolean, enabled: boolean) {
  const utils = trpc.useUtils()
  const input = useMemo(() => ({ kind, kinds: [...STUDIO_KINDS], favorites, limit: PAGE_SIZE }), [kind, favorites])
  const first = trpc.studio.list.useQuery(input, {
    enabled,
    refetchInterval: (query) => (query.state.data?.active ? POLL_ACTIVE_MS : POLL_IDLE_MS),
  })
  const scope = `${kind}:${favorites}`
  const [stored, setOlder] = useState<OlderPages>({ scope, items: [], nextBefore: undefined, loading: false })
  const older = stored.scope === scope ? stored : { scope, items: [], nextBefore: undefined, loading: false }

  const items = useMemo(() => mergeGenerations(first.data?.items ?? [], older.items), [first.data, older.items])
  const nextBefore = older.nextBefore !== undefined ? older.nextBefore : first.data?.nextBefore ?? null

  const loadMore = useCallback(async () => {
    if (older.loading || nextBefore === null) return
    setOlder({ ...older, loading: true, failed: false })
    try {
      const page = await utils.studio.list.fetch({ ...input, before: nextBefore })
      setOlder((prev) => (prev.scope !== scope ? prev : { scope, items: mergeGenerations(page.items, prev.items), nextBefore: page.nextBefore, loading: false }))
    } catch {
      setOlder((prev) => (prev.scope !== scope ? prev : { ...prev, loading: false, failed: true }))
    }
  }, [older, nextBefore, utils, input, scope])

  /** A generation the server just returned (favourite, cancel): shown at once, the next poll confirms it. */
  const patch = useCallback((generation: StudioGeneration) => {
    utils.studio.list.setData(input, (page) => (page ? { ...page, items: page.items.map((item) => (item.id === generation.id ? generation : item)) } : page))
    setOlder((prev) => ({ ...prev, items: prev.items.map((item) => (item.id === generation.id ? generation : item)) }))
  }, [utils, input])
  const drop = useCallback((id: string) => {
    utils.studio.list.setData(input, (page) => (page ? { ...page, items: page.items.filter((item) => item.id !== id) } : page))
    setOlder((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== id) }))
  }, [utils, input])

  return {
    items, loading: first.isLoading, active: first.data?.active ?? false, hasMore: nextBefore !== null, loadingMore: older.loading, loadMoreFailed: older.failed === true, loadMore, patch, drop,
    // Only while there is nothing to show: a failed poll over a loaded list keeps the list.
    error: first.error && !first.data ? first.error : null,
    reload: () => void first.refetch(),
  }
}

const REMOVE_TITLE: Record<StudioKind, string> = {
  image: "studio.remove.titleImage", video: "studio.remove.titleVideo", audio: "studio.remove.titleAudio", transcript: "studio.remove.titleTranscript",
}

/** Me → Студия: the owner generates pictures, videos, sound and transcripts himself. */
export function StudioView() {
  const t = useT()
  const utils = trpc.useUtils()
  const confirm = useConfirm()

  const [kind, setKindState] = useState<StudioKind>(() => { const saved = remembered.get("kind"); return isStudioKind(saved) ? saved : "image" })
  const setKind = (next: StudioKind) => { setKindState(next); remembered.set("kind", next) }
  const [favorites, setFavorites] = useState(false)
  const [connectionsOpen, setConnectionsOpen] = useState(false)
  const [drafts, setDrafts] = useState<Record<StudioKind, Draft>>(() => Object.fromEntries(STUDIO_KINDS.map((kind) => [kind, emptyDraft(kind)])) as Record<StudioKind, Draft>)
  /** What was typed for each kind of sound: speech text never turns up in the music or effects field. */
  const soundPrompts = useRef<Record<StudioAudioKind, string>>({ speech: "", music: "", sfx: "" })
  const updateDraft = useCallback((target: StudioKind, change: Partial<Draft> | ((draft: Draft) => Partial<Draft>)) => {
    setDrafts((all) => {
      const current = all[target]
      const patch = typeof change === "function" ? change(current) : change
      let next: Draft = { ...current, ...patch }
      if (target === "audio" && next.audioKind !== current.audioKind) {
        soundPrompts.current[current.audioKind] = current.prompt
        // A change that brings its own text (the form refilled from a result) keeps it; a plain switch of kind opens that kind's own draft.
        if (!("prompt" in patch)) next = { ...next, prompt: soundPrompts.current[next.audioKind] }
      }
      return { ...all, [target]: next }
    })
  }, [])
  const [uploading, setUploading] = useState(0)
  const [viewerKey, setViewerKey] = useState<string | null>(null)
  const [canceling, setCanceling] = useState<ReadonlySet<string>>(new Set())
  const [retrying, setRetrying] = useState<ReadonlySet<string>>(new Set())
  /** A request is on its way: a second click before React redraws the button must not send (and bill) it twice. */
  const sending = useRef(false)
  const [downloading, setDownloading] = useState(false)
  const [refreshingCatalog, setRefreshingCatalog] = useState(false)
  const promptRef = useRef<HTMLTextAreaElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLDivElement>(null)

  const providers = trpc.studio.providers.useQuery()
  const connected = providers.data?.some((provider) => provider.connected) ?? false
  // Settings → «Инструменты агентов» → «Подключить в Студии» lands here. With nothing connected the page itself is the
  // list of services; otherwise the dialog opens.
  const [connectionsRequested, setConnectionsRequested] = useAtom(studioConnectionsRequestAtom)
  useEffect(() => {
    if (!connectionsRequested || !providers.data) return
    setConnectionsRequested(false)
    if (providers.data.some((provider) => provider.connected)) setConnectionsOpen(true)
  }, [connectionsRequested, providers.data, setConnectionsRequested])
  const spend = trpc.studio.spend.useQuery(undefined, { enabled: connected, refetchInterval: 60_000 })
  const imageCatalog = trpc.studio.catalog.useQuery({ kind: "image" }, { enabled: connected, staleTime: 5 * 60_000 })
  const videoCatalog = trpc.studio.catalog.useQuery({ kind: "video" }, { enabled: connected, staleTime: 5 * 60_000 })
  // Sound and transcripts ask their providers only once the owner opens them (a local engine may have to answer).
  const audioCatalog = trpc.studio.catalog.useQuery({ kind: "audio" }, { enabled: connected && kind === "audio", staleTime: 5 * 60_000 })
  const transcriptCatalog = trpc.studio.catalog.useQuery({ kind: "transcript" }, { enabled: connected && kind === "transcript", staleTime: 5 * 60_000 })
  const catalog = kind === "video" ? videoCatalog : kind === "audio" ? audioCatalog : kind === "transcript" ? transcriptCatalog : imageCatalog
  const draft = drafts[kind]
  const models = useMemo(() => {
    const all = catalog.data?.models ?? []
    return kind === "audio" ? all.filter((item) => item.audioKind === draft.audioKind) : all
  }, [catalog.data, kind, draft.audioKind])
  const model = useMemo(() => pickModel(models, draft.modelKey), [models, draft.modelKey])
  const providerLabels = useMemo<Record<string, string>>(
    () => Object.fromEntries((providers.data ?? []).filter((provider) => provider.custom).map((provider) => [provider.id, provider.custom!.label])),
    [providers.data],
  )
  const engineStates = useMemo<StudioEngineStates>(
    () => Object.fromEntries((providers.data ?? []).filter((provider) => provider.engine).map((provider) => [provider.id, provider.engine!.state])),
    [providers.data],
  )

  const gallery = useStudioGallery(kind, favorites, connected)
  const tiles = useMemo(() => galleryTiles(gallery.items), [gallery.items])
  const mediaTiles = useMemo(() => tiles.filter(isOpenableTile), [tiles])
  const viewerIndex = viewerKey ? mediaTiles.findIndex((tile) => tile.key === viewerKey) : -1
  const viewerTile = viewerIndex >= 0 ? mediaTiles[viewerIndex]! : null

  // A job that finished changes the month's spend.
  const wasActive = useRef(false)
  useEffect(() => {
    if (wasActive.current && !gallery.active) void utils.studio.spend.invalidate()
    wasActive.current = gallery.active
  }, [gallery.active, utils])

  const addInput = trpc.studio.addInput.useMutation()
  const generate = trpc.studio.generate.useMutation()
  const cancel = trpc.studio.cancel.useMutation()
  const remove = trpc.studio.remove.useMutation()
  const setFavorite = trpc.studio.setFavorite.useMutation()

  const pickModelFor = (picked: StudioModel) => {
    updateDraft(picked.kind, { modelKey: modelKey(picked) })
    remembered.set(modelMemory(picked.kind, picked.audioKind ?? draft.audioKind), modelKey(picked))
  }

  /** The form's own changes; switching speech / music / effects also brings back that kind's last model. */
  const changeDraft = (change: Partial<StudioFormState>) => {
    if (kind === "audio" && change.audioKind && change.audioKind !== draft.audioKind) {
      remembered.set("audioKind", change.audioKind)
      updateDraft(kind, { ...change, modelKey: remembered.get(modelMemory(kind, change.audioKind)) })
    } else updateDraft(kind, change)
  }

  const audioUpload = useStudioAudioUpload({ onReady: (inputAudio) => updateDraft("transcript", { inputAudio }) })

  const refreshCatalog = async () => {
    setRefreshingCatalog(true)
    try {
      const fresh = await utils.studio.catalog.fetch({ kind, refresh: true })
      utils.studio.catalog.setData({ kind }, fresh)
    } catch (error) {
      toast.error(t("studio.models.loadFailed"), { description: failureText(error, t) })
    } finally {
      setRefreshingCatalog(false)
    }
  }

  const addFiles = async (files: File[]) => {
    const target = kind
    const megabytes = Math.round(STUDIO_LIMITS.inputImageBytesMax / 1024 / 1024)
    const usable = files.filter((file) => {
      if (!isStudioInputMime(file.type)) { toast.error(t("studio.form.refWrongType")); return false }
      if (file.size > STUDIO_LIMITS.inputImageBytesMax) { toast.error(t("studio.form.refTooLarge", { max: megabytes })); return false }
      return true
    })
    if (usable.length === 0) return
    setUploading((count) => count + usable.length)
    for (const file of usable) {
      try {
        if (!isStudioInputMime(file.type)) continue
        const { assetId } = await addInput.mutateAsync({ name: file.name || "image", mime: file.type, base64: await readBase64(file) })
        updateDraft(target, (current) => ({ refs: current.refs.includes(assetId) ? current.refs : [...current.refs, assetId] }))
      } catch (error) {
        toast.error(t("studio.form.refFailed"), { description: failureText(error, t) })
      } finally {
        setUploading((count) => Math.max(0, count - 1))
      }
    }
  }

  /** In one column the gallery lies under the form, so a job that just started would appear off-screen. */
  const showNewJob = () => requestAnimationFrame(() => {
    const panel = panelRef.current
    const main = mainRef.current
    if (panel && main && main.offsetTop >= panel.offsetTop + panel.offsetHeight) main.scrollIntoView?.({ block: "start", behavior: "smooth" })
  })

  /** Sends one request; false when it did not start. Never two at once from this page. */
  const send = async (input: ReturnType<typeof buildGenerateInput>): Promise<boolean> => {
    if (sending.current) return false
    sending.current = true
    try {
      await generate.mutateAsync(input)
      setFavorites(false)
      await utils.studio.list.invalidate()
      return true
    } catch (error) {
      toast.error(t("studio.form.generateFailed"), { description: failureText(error, t) })
      return false
    } finally {
      sending.current = false
    }
  }

  const runGenerate = async () => {
    if (!model || generateBlocker(model, draft) !== null || generate.isPending) return
    if (await send(buildGenerateInput(model, draft))) showNewJob()
  }

  const focusForm = () => requestAnimationFrame(() => {
    panelRef.current?.scrollIntoView?.({ block: "nearest" })
    promptRef.current?.focus()
  })

  /** «Повторить» on a failed or canceled card: the same request again, at once. The failed card stays until the owner removes it. */
  const retry = async (generation: StudioGeneration) => {
    setRetrying((ids) => new Set(ids).add(generation.id))
    try {
      await send(retryInput(generation, generation.kind === "audio" ? audioCatalog.data?.models.find((item) => item.provider === generation.provider && item.id === generation.model) : null))
    } finally {
      setRetrying((ids) => { const next = new Set(ids); next.delete(generation.id); return next })
    }
  }

  /** «Использовать снова» in the viewer: the request goes back into the form. */
  const repeat = (generation: StudioGeneration) => {
    setViewerKey(null)
    setKind(generation.kind)
    const form = formFromGeneration(generation)
    if (generation.kind === "audio" && form.audioKind) remembered.set("audioKind", form.audioKind)
    updateDraft(generation.kind, { ...form, modelKey: generationModelKey(generation) })
    focusForm()
  }

  /** «Расшифровать» on a speech result: that sound becomes the transcript form's recording. */
  const transcribeOutput = (tile: StudioTile) => {
    if (!tile.output) return
    setViewerKey(null)
    setKind("transcript")
    updateDraft("transcript", transcribeFormFrom(tile.output, tile.generation))
    focusForm()
  }

  /** «Озвучить» on a transcript: its text goes into the speech form. */
  const speakTranscript = (generation: StudioGeneration) => {
    const patch = speechFormFromTranscript(generation, STUDIO_LIMITS.speechTextMax)
    if (!patch) return
    setViewerKey(null)
    setKind("audio")
    remembered.set("audioKind", "speech")
    updateDraft("audio", { ...patch, modelKey: remembered.get(modelMemory("audio", "speech")) })
    focusForm()
  }

  const videoFromImage = useMemo(() => videoModelForImage(videoCatalog.data?.models ?? [], drafts.video.modelKey), [videoCatalog.data, drafts.video.modelKey])
  const makeVideo = (tile: StudioTile) => {
    if (!videoFromImage || !tile.output) return
    setViewerKey(null)
    setKind("video")
    updateDraft("video", (current) => ({ modelKey: modelKey(videoFromImage), refs: [tile.output!.assetId], prompt: current.prompt || tile.generation.prompt }))
    focusForm()
  }

  const imageFromImage = useMemo(() => imageModelForImage(imageCatalog.data?.models ?? [], drafts.image.modelKey), [imageCatalog.data, drafts.image.modelKey])
  const useAsSource = (tile: StudioTile) => {
    if (!imageFromImage || !tile.output) return
    setViewerKey(null)
    setKind("image")
    updateDraft("image", { modelKey: modelKey(imageFromImage), refs: [tile.output.assetId] })
    focusForm()
  }

  /** A reference whose file is gone (the generation it came from was deleted) leaves the form, with a word why. */
  const dropMissingRef = (assetId: string) => {
    updateDraft(kind, (current) => ({ refs: current.refs.filter((id) => id !== assetId) }))
    toast.error(t("studio.form.refMissing"))
  }

  const cancelJob = async (generation: StudioGeneration) => {
    setCanceling((ids) => new Set(ids).add(generation.id))
    try {
      gallery.patch(await cancel.mutateAsync({ id: generation.id }))
    } catch (error) {
      toast.error(t("studio.job.cancelFailed"), { description: failureText(error, t) })
    } finally {
      setCanceling((ids) => { const next = new Set(ids); next.delete(generation.id); return next })
      void utils.studio.list.invalidate()
    }
  }

  const removeNow = async (generation: StudioGeneration) => {
    try {
      await remove.mutateAsync({ id: generation.id })
      if (viewerTile?.generation.id === generation.id) setViewerKey(null)
      gallery.drop(generation.id)
      void utils.studio.list.invalidate()
    } catch (error) {
      toast.error(t("studio.remove.failed"), { description: failureText(error, t) })
    }
  }
  /** A result is deleted for good (its files too), so the owner confirms; a failed or canceled card has nothing to lose. */
  const removeResult = async (generation: StudioGeneration) => {
    const ok = await confirm({
      title: t(REMOVE_TITLE[generation.kind]),
      description: t((generation.outputs?.length ?? 0) > 1 ? "studio.remove.textMany" : "studio.remove.text", { count: generation.outputs?.length ?? 1 }),
      confirmText: t("common.delete"),
      destructive: true,
    })
    if (ok) await removeNow(generation)
  }

  const toggleFavorite = async (generation: StudioGeneration) => {
    gallery.patch({ ...generation, favorite: !generation.favorite })
    try {
      gallery.patch(await setFavorite.mutateAsync({ id: generation.id, favorite: !generation.favorite }))
    } catch (error) {
      gallery.patch(generation)
      toast.error(t("studio.actions.favoriteFailed"), { description: failureText(error, t) })
    }
  }

  const download = async (tile: StudioTile) => {
    if (!tile.output) return
    const bridge = window.goraChatFiles
    setDownloading(true)
    try {
      if (!bridge) throw new Error("unavailable")
      const result = await bridge.saveAs({ assetId: tile.output.assetId, name: downloadName(tile.generation, tile.output, tile.outputIndex) })
      if (result.saved) toast.success(t("chatTools.chatFile.saved"))
    } catch {
      toast.error(t("chatTools.chatFile.error.failed"))
    } finally {
      setDownloading(false)
    }
  }

  const copyPrompt = async (generation: StudioGeneration) => {
    try {
      await navigator.clipboard.writeText(generation.prompt)
      toast.success(t("common.copied"))
    } catch {
      toast.error(t("studio.actions.copyFailed"))
    }
  }

  const spendChip = spend.data ? (
    <span
      className="studio-spend"
      data-studio-spend
      title={[
        t("studio.spend.today", { amount: formatUsd(spend.data.todayUsd) }),
        ...spend.data.byProvider.filter((row) => row.monthUsd > 0).map((row) => `${providerName(row.provider, undefined, providerLabels)}: ${formatUsd(row.monthUsd)}`),
        ...(spend.data.includesEstimates ? [t("studio.spend.estimatedNote")] : []),
      ].join("\n")}
    >
      {t(spend.data.includesEstimates ? "studio.spend.monthEstimated" : "studio.spend.month", { amount: formatUsd(spend.data.monthUsd) })}
    </span>
  ) : null

  return (
    <div className="studio-root" data-studio-root>
      <DashboardHeader
        title={t("studio.title")}
        meta={connected ? (
          <IconSwitch
            aria-label={t("studio.kind.label")}
            value={kind}
            onChange={setKind}
            options={[
              { value: "image", label: t("studio.kind.image"), icon: <Image className="size-4" /> },
              { value: "video", label: t("studio.kind.video"), icon: <FileVideo className="size-4" /> },
              { value: "audio", label: t("studio.kind.audio"), icon: <StudioAudioIcon className="size-4" /> },
              { value: "transcript", label: t("studio.kind.transcript"), icon: <StudioTranscriptIcon className="size-4" /> },
            ]}
          />
        ) : null}
        actions={(
          <>
            {connected && spendChip}
            {connected && (
              <IconAction label={t("studio.header.favorites")} pressed={favorites} onClick={() => setFavorites((on) => !on)}>
                <Star fill={favorites ? "currentColor" : "none"} />
              </IconAction>
            )}
            <IconAction label={t("studio.connections.title")} onClick={() => setConnectionsOpen(true)}><Plug /></IconAction>
          </>
        )}
      />

      {providers.isLoading ? (
        <div className="studio-gallery-empty"><p className="studio-empty-hint">{t("common.loading")}</p></div>
      ) : providers.error ? (
        <div className="studio-gallery-empty" role="alert">
          <p className="studio-empty-title">{t("studio.loadFailed")}</p>
          <p className="studio-empty-hint">{failureText(providers.error, t)}</p>
          <button type="button" className="studio-secondary" onClick={() => void providers.refetch()}>{t("common.retry")}</button>
        </div>
      ) : !connected ? (
        <div className="studio-welcome" data-studio-welcome>
          <div className="studio-welcome-column">
            <Studio className="size-5 text-muted-foreground" />
            <p className="studio-empty-title">{t("studio.welcome.title")}</p>
            <p className="studio-empty-hint">{t("studio.welcome.text")}</p>
            <StudioConnections />
          </div>
        </div>
      ) : (
        <div className="studio-body">
          <div className="studio-panel" ref={panelRef}>
            <StudioForm
              kind={kind}
              models={models}
              catalogErrors={catalog.data?.errors}
              catalogLoading={catalog.isLoading}
              catalogFailed={Boolean(catalog.error) && !catalog.data}
              onRefreshCatalog={() => void refreshCatalog()}
              refreshingCatalog={refreshingCatalog}
              model={model}
              form={draft}
              onPickModel={pickModelFor}
              onChange={changeDraft}
              onAddFiles={(files) => void addFiles(files)}
              uploading={uploading}
              onRefMissing={dropMissingRef}
              onGenerate={() => void runGenerate()}
              generating={generate.isPending}
              promptRef={promptRef}
              audioUpload={audioUpload}
              engineStates={engineStates}
              providerLabels={providerLabels}
              onOpenEngines={() => setConnectionsOpen(true)}
              onOpenConnections={() => setConnectionsOpen(true)}
            />
          </div>
          <div className="studio-main" ref={mainRef}>
            <StudioGallery
              kind={kind}
              tiles={tiles}
              loading={gallery.loading}
              favoritesOnly={favorites}
              hasMore={gallery.hasMore}
              loadingMore={gallery.loadingMore}
              loadMoreFailed={gallery.loadMoreFailed}
              loadError={gallery.error ? failureText(gallery.error, t) : null}
              onReload={gallery.reload}
              retrying={retrying}
              onLoadMore={() => void gallery.loadMore()}
              onOpen={(tile) => setViewerKey(tile.key)}
              onCancel={(generation) => void cancelJob(generation)}
              onRetry={(generation) => void retry(generation)}
              onRemove={(generation) => void removeNow(generation)}
              onToggleFavorite={(generation) => void toggleFavorite(generation)}
              canceling={canceling}
            />
          </div>
        </div>
      )}

      <StudioViewer
        tile={viewerTile}
        onClose={() => setViewerKey(null)}
        onPrev={viewerIndex > 0 ? () => setViewerKey(mediaTiles[viewerIndex - 1]!.key) : undefined}
        onNext={viewerIndex >= 0 && viewerIndex < mediaTiles.length - 1 ? () => setViewerKey(mediaTiles[viewerIndex + 1]!.key) : undefined}
        onDownload={(tile) => void download(tile)}
        onCopyPrompt={(generation) => void copyPrompt(generation)}
        onRepeat={repeat}
        onMakeVideo={videoFromImage ? makeVideo : undefined}
        onUseAsSource={imageFromImage ? useAsSource : undefined}
        onTranscribe={transcribeOutput}
        onSpeak={speakTranscript}
        onToggleFavorite={(generation) => void toggleFavorite(generation)}
        onRemove={(generation) => void removeResult(generation)}
        downloading={downloading}
      />
      <StudioConnectionsDialog open={connectionsOpen} onOpenChange={setConnectionsOpen} />
    </div>
  )
}
