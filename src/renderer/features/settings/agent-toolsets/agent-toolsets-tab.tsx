"use client"

import { useEffect, useId, useMemo, useState, type ReactNode } from "react"
import { useSetAtom } from "jotai"
import { toast } from "sonner"
import { Box, ChevronDown, Crop, FileVideo, Globe, Image, Key, Scale, X, type LucideIcon } from "../../../icons/gora"
import { StudioAudioIcon, StudioTranscriptIcon } from "../../../icons/gora/studio-audio"
import { Checkbox } from "../../../components/ui/checkbox"
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover"
import { Switch } from "../../../components/ui/switch"
import { useT } from "../../../lib/i18n"
import { trpc } from "../../../lib/trpc"
import type { AgentStudioDefaults, AgentToolsetId, AgentToolsetView, AgentToolsetsOverview, AgentToolsetsPatch } from "../../../../shared/agent-toolsets"
import type { StudioAudioKind, StudioKind } from "../../../../shared/studio"
import { dashboardSectionAtom, desktopViewAtom, rootViewAtom } from "../../agents/atoms"
import { ChipGroup } from "../../studio/studio-controls"
import { StudioModelList } from "../../studio/studio-model-picker"
import { failureText, formatUsd, modelKey } from "../../studio/studio-model"
import { studioConnectionsRequestAtom } from "../../studio/studio-state"
import "../../studio/studio.css"
import { SettingsCaption, SettingsGroup, SettingsRow, SettingsSection } from "../settings-layout"
import { ProjectPicker, type PickerProject } from "../settings-project-picker"
import { MONEY_MAX, TOOLSET_DEFAULTS, applyToolsetsPatch, capReached, defaultOf, orderedSets, parseUsd, pathName, policyPatch, unavailableKey, usdFieldText, whereSummary, worksNowhere, type MoneyField } from "./agent-toolsets-model"
import "./agent-toolsets.css"

/** Each set has its own drawing. */
const ICONS: Record<AgentToolsetId, LucideIcon> = {
  "studio-image": Image,
  "studio-video": FileVideo,
  "studio-audio": StudioAudioIcon,
  "studio-transcribe": StudioTranscriptIcon,
  "studio-providers": Key,
  "media-process": Crop,
  blender: Box,
  browser: Globe,
  decisions: Scale,
}
/** Pack keys per set (settings.agentTools.sets.<key>). */
const KEYS: Record<AgentToolsetId, string> = {
  "studio-image": "studioImage",
  "studio-video": "studioVideo",
  "studio-audio": "studioAudio",
  "studio-transcribe": "studioTranscribe",
  "studio-providers": "studioProviders",
  "media-process": "mediaProcess",
  blender: "blender",
  browser: "browser",
  decisions: "decisions",
}

/**
 * «Инструменты агентов»: what Gora's agents may use and where. One row per set with a switch; a row opens to «Где работает»
 * (the main chat, all or chosen projects) and, for the two Студия sets, the model agents take when they name none. Below,
 * the agents' spend guard. Every change is saved at once.
 */
export function AgentToolsetsTab() {
  const t = useT()
  const utils = trpc.useUtils()
  const overview = trpc.agentToolsets.overview.useQuery(undefined, { refetchInterval: 60_000 })
  const update = trpc.agentToolsets.update.useMutation()
  const projects = trpc.projects.list.useQuery()
  const [open, setOpen] = useState<AgentToolsetId | null>(null)

  /** Shown at once; the server's answer replaces it, a failure puts the old state back and says why. */
  const save = async (patch: AgentToolsetsPatch) => {
    const previous = utils.agentToolsets.overview.getData()
    utils.agentToolsets.overview.setData(undefined, (current: AgentToolsetsOverview | undefined) => (current ? applyToolsetsPatch(current, patch) : current))
    try {
      utils.agentToolsets.overview.setData(undefined, await update.mutateAsync(patch))
    } catch (error) {
      utils.agentToolsets.overview.setData(undefined, previous)
      toast.error(t("settings.agentTools.saveFailed"), { description: failureText(error, t) })
    }
  }

  const data = overview.data
  if (!data) {
    return (
      <SettingsSection title={t("settings.agentTools.title")} description={t("settings.agentTools.description")}>
        {overview.error ? (
          <div className="agent-tools-note" role="alert" data-agent-tools-error>
            <span>{t("settings.agentTools.loadFailed")}</span>
            <button type="button" className="studio-secondary" onClick={() => void overview.refetch()}>{t("common.retry")}</button>
          </div>
        ) : (
          <SettingsCaption>{t("common.loading")}</SettingsCaption>
        )}
      </SettingsSection>
    )
  }

  const sets = orderedSets(data)
  const spentText = `${data.agentMonthIncludesEstimates && data.agentMonthUsd > 0 ? "≈ " : ""}${formatUsd(data.agentMonthUsd)}`
  const reached = capReached(data.agentMonthUsd, data.guard.monthlyCapUsd)
  const pickerProjects: readonly PickerProject[] = projects.data ?? []

  return (
    <>
      <SettingsSection title={t("settings.agentTools.title")} description={t("settings.agentTools.description")}>
        <SettingsGroup data-agent-tools>
          {sets.map((set) => (
            <ToolsetRow
              key={set.id}
              set={set}
              open={open === set.id}
              onToggleOpen={() => setOpen((current) => (current === set.id ? null : set.id))}
              projects={pickerProjects}
              defaults={data.defaults}
              onPolicy={(change) => void save(policyPatch(set, change))}
              onDefaultModel={(field, value) => void save({ defaults: { ...data.defaults, [field]: value } })}
            />
          ))}
        </SettingsGroup>
      </SettingsSection>

      <SettingsSection id="agent-spend" title={t("settings.agentTools.spend.title")} description={t("settings.agentTools.spend.description")}>
        <SettingsGroup data-agent-spend>
          <MoneyRow
            field="approveAboveUsd"
            label={t("settings.agentTools.spend.approveAbove")}
            description={t("settings.agentTools.spend.approveAboveHint")}
            value={data.guard.approveAboveUsd}
            onSave={(value) => void save({ guard: { ...data.guard, approveAboveUsd: value } })}
          />
          <MoneyRow
            field="monthlyCapUsd"
            label={t("settings.agentTools.spend.monthlyCap")}
            description={t("settings.agentTools.spend.monthlyCapHint")}
            value={data.guard.monthlyCapUsd}
            onSave={(value) => void save({ guard: { ...data.guard, monthlyCapUsd: value } })}
          />
          <SettingsRow
            label={t("settings.agentTools.spend.spent")}
            description={reached ? <span className="agent-tools-error" data-agent-spent-reached>{t("settings.agentTools.spend.capReached")}</span> : undefined}
          >
            <span className="agent-tools-spent" data-agent-spent data-reached={reached || undefined}>
              {data.guard.monthlyCapUsd > 0 ? t("settings.agentTools.spend.spentOf", { spent: spentText, cap: formatUsd(data.guard.monthlyCapUsd) }) : spentText}
            </span>
          </SettingsRow>
        </SettingsGroup>
      </SettingsSection>
    </>
  )
}

function ToolsetRow({ set, open, onToggleOpen, projects, defaults, onPolicy, onDefaultModel }: {
  set: AgentToolsetView
  open: boolean
  onToggleOpen: () => void
  projects: readonly PickerProject[]
  defaults: AgentStudioDefaults
  onPolicy: (change: Partial<AgentToolsetView["policy"]>) => void
  onDefaultModel: (field: keyof AgentStudioDefaults, value: string | null) => void
}) {
  const t = useT()
  const Icon = ICONS[set.id]
  const key = KEYS[set.id]
  const name = t(`settings.agentTools.sets.${key}.name`)
  const panelId = useId()
  const hubId = useId()
  const openStudio = useOpenStudioConnections()
  const fields = TOOLSET_DEFAULTS[set.id] ?? []

  const chosen = set.policy.projectPaths
  const byPath = useMemo(() => new Map(projects.filter((project) => project.path).map((project) => [project.path!, project])), [projects])
  const addable = useMemo(() => projects.filter((project) => project.path && !chosen.includes(project.path)), [projects, chosen])

  return (
    <div className="agent-tools-set" data-agent-toolset={set.id} data-enabled={set.policy.enabled} data-available={set.available}>
      <div className="agent-tools-row">
        <Icon className="agent-tools-icon" />
        <div className="agent-tools-copy">
          <span className="agent-tools-name">{name}</span>
          <span className="agent-tools-text">
            {t(`settings.agentTools.sets.${key}.text`)}
            {set.spec.paid && (
              <>{" "}<button type="button" className="studio-link" onClick={showSpend} data-agent-tools-paid>{t("settings.agentTools.paid")}</button></>
            )}
          </span>
          {!set.available && (
            <span className="agent-tools-text agent-tools-unavailable" data-agent-tools-unavailable={set.unavailableReason ?? "other"}>
              {t(unavailableKey(set.unavailableReason, set.id))}
              {set.unavailableReason === "no-provider" && (
                <>{" "}<button type="button" className="studio-link" onClick={openStudio} data-agent-tools-connect>{t("settings.agentTools.unavailable.connect")}</button></>
              )}
            </span>
          )}
        </div>
        <button type="button" className="agent-tools-where" aria-expanded={open} aria-controls={panelId} onClick={onToggleOpen} title={t("settings.agentTools.where.title")} data-agent-tools-where data-off={!set.policy.enabled || undefined} data-nowhere={worksNowhere(set) || undefined}>
          <span>{whereSummary(set, t)}</span>
          <ChevronDown aria-hidden="true" />
        </button>
        <Switch checked={set.policy.enabled} onCheckedChange={(enabled) => onPolicy({ enabled })} aria-label={name} data-agent-tools-switch />
      </div>

      {open && (
        <div className="agent-tools-panel" id={panelId} role="group" aria-label={t("settings.agentTools.where.titleFor", { name })}>
          {set.spec.hubCapable && (
            <label className="agent-tools-check" htmlFor={hubId}>
              <Checkbox id={hubId} checked={set.policy.hub} onCheckedChange={(value) => onPolicy({ hub: value === true })} data-agent-tools-hub />
              <span>{t("settings.agentTools.where.hub")}</span>
            </label>
          )}
          <ChipGroup
            name="projects"
            label={t("settings.agentTools.where.projects")}
            options={["all", "selected"] as const}
            value={set.policy.projects}
            onChange={(projectsMode) => onPolicy({ projects: projectsMode })}
            format={(value) => t(value === "all" ? "settings.agentTools.where.all" : "settings.agentTools.where.selected")}
          />
          {set.policy.projects === "selected" && (
            <div className="agent-tools-projects" data-agent-tools-projects>
              {chosen.map((path) => {
                const label = byPath.get(path)?.name ?? pathName(path)
                return (
                  <span key={path} className="agent-tools-project" title={path}>
                    <span>{label}</span>
                    <button type="button" aria-label={t("settings.agentTools.where.removeProject", { name: label })} onClick={() => onPolicy({ projectPaths: chosen.filter((item) => item !== path) })}><X aria-hidden="true" /></button>
                  </span>
                )
              })}
              {addable.length > 0 && (
                <ProjectPicker
                  projects={addable}
                  selectedId={null}
                  label={t("settings.agentTools.where.addProject")}
                  placeholder=""
                  hotkey={false}
                  onSelect={(id) => {
                    const path = addable.find((project) => project.id === id)?.path
                    if (path) onPolicy({ projectPaths: [...chosen, path] })
                  }}
                />
              )}
              {chosen.length === 0 && <span className="agent-tools-text">{t("settings.agentTools.where.noneChosen")}</span>}
            </div>
          )}
          {fields.map(({ field, kind, audioKind }) => (
            <DefaultModel
              key={field}
              field={field}
              named={fields.length > 1}
              kind={kind}
              audioKind={audioKind}
              value={defaultOf(defaults, field)}
              available={set.available}
              onChange={(value) => onDefaultModel(field, value)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * «Модель по умолчанию» of a Студия set: the model agents take when a call names none. A set with several (sound: speech, music,
 * effects) names the field; the audio catalog is narrowed to the field's own kind of sound.
 */
function DefaultModel({ field, named, kind, audioKind, value, available, onChange }: {
  field: keyof AgentStudioDefaults
  /** The set holds several defaults: the label names this one. */
  named: boolean
  kind: StudioKind
  audioKind: StudioAudioKind | null
  value: string | null
  available: boolean
  onChange: (value: string | null) => void
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const labelId = useId()
  const catalog = trpc.studio.catalog.useQuery({ kind }, { enabled: available, staleTime: 5 * 60_000, retry: false })
  const allModels = catalog.data?.models
  const models = useMemo(() => (allModels ?? []).filter((model) => !audioKind || model.audioKind === audioKind), [allModels, audioKind])
  const chosen = value ? models.find((model) => modelKey(model) === value) : null
  // A saved model the catalog no longer lists still shows by its id.
  const text: ReactNode = chosen ? chosen.label : value ? value.slice(value.indexOf(":") + 1) : t("settings.agentTools.model.none")
  return (
    <div className="studio-field" data-agent-tools-model={field}>
      <div className="studio-label" id={labelId}>
        {named ? t("settings.agentTools.model.labelFor", { field: t(`settings.agentTools.model.fields.${field}`) }) : t("settings.agentTools.model.label")}
        {!value && <span className="studio-label-note">{t("settings.agentTools.model.noneHint")}</span>}
      </div>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" className="agent-tools-model" aria-labelledby={labelId} disabled={!available} data-agent-tools-model-trigger>
            <span>{text}</span>
            <ChevronDown aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="start" sideOffset={6} className="studio-models-popover p-0">
          {value && (
            <button type="button" className="agent-tools-model-clear" onClick={() => { onChange(null); setOpen(false) }} data-agent-tools-model-clear>
              {t("settings.agentTools.model.clear")}
            </button>
          )}
          <StudioModelList
            models={models}
            errors={catalog.data?.errors}
            loading={catalog.isLoading}
            selectedKey={value}
            onPick={(model) => { onChange(modelKey(model)); setOpen(false) }}
          />
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** A sum in dollars: saved when the field is left or Enter is pressed; a wrong value stays in the field with the reason. */
function MoneyRow({ field, label, description, value, onSave }: { field: MoneyField; label: string; description: string; value: number; onSave: (value: number) => void }) {
  const t = useT()
  const id = useId()
  const errorId = useId()
  const [text, setText] = useState(() => usdFieldText(value))
  const [invalid, setInvalid] = useState(false)
  // The saved value changed (the server's answer, a rollback): the field follows unless the owner is fixing a wrong one.
  useEffect(() => { setText(usdFieldText(value)); setInvalid(false) }, [value])

  const commit = () => {
    const parsed = parseUsd(text, MONEY_MAX[field])
    if (parsed === null) { setInvalid(true); return }
    setInvalid(false)
    setText(usdFieldText(parsed))
    if (parsed !== value) onSave(parsed)
  }

  return (
    <SettingsRow
      label={label}
      htmlFor={id}
      description={invalid
        ? <span id={errorId} className="agent-tools-error" role="alert" data-agent-tools-money-error={field}>{t("settings.agentTools.spend.invalid", { max: formatUsd(MONEY_MAX[field]) })}</span>
        : description}
    >
      <span className="agent-tools-money" data-invalid={invalid || undefined}>
        <span aria-hidden="true">$</span>
        <input
          id={id}
          inputMode="decimal"
          autoComplete="off"
          value={text}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? errorId : undefined}
          onChange={(event) => { setText(event.target.value); if (invalid) setInvalid(false) }}
          onBlur={commit}
          onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); commit() } }}
          data-agent-tools-money={field}
        />
      </span>
    </SettingsRow>
  )
}

/** «Платно: лимиты ниже»: the spend guard sits under the six rows; the link brings it into view. */
const showSpend = () => {
  const section = document.querySelector<HTMLElement>('[data-settings-section="agent-spend"]')
  section?.scrollIntoView?.({ behavior: window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" })
  section?.focus({ preventScroll: true })
}

/** Leaves settings for Me → Студия with its connections on show. */
function useOpenStudioConnections() {
  const setDesktop = useSetAtom(desktopViewAtom)
  const setRoot = useSetAtom(rootViewAtom)
  const setSection = useSetAtom(dashboardSectionAtom)
  const request = useSetAtom(studioConnectionsRequestAtom)
  return () => {
    request(true)
    setRoot("dashboard")
    setSection("studio")
    setDesktop(null)
  }
}
