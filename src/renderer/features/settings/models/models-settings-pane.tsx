import React, { useMemo } from "react"
import { useT } from "../../../lib/i18n"
import { Button } from "../../../components/ui/button"
import { SegmentedControl } from "../../../components/ui/segmented-control"
import { Select, SelectContent, SelectItem, SelectTrigger } from "../../../components/ui/select"
import { Switch } from "../../../components/ui/switch"
import { getProfileKey, useRuntimeTarget } from "../../../lib/runtime-target"
import { IconAction } from "../../../components/ui/icon-action"
import { X } from "../../../icons/gora"
import { SettingsDisclosure, SettingsSection } from "../settings-layout"
import { appStore } from "../../../lib/jotai-store"
import { ModelRow, Note } from "./model-row"
import { SubagentRouting } from "../routing-policy"
import { SubagentDefaults } from "../subagent-defaults"
import { effortOfLevel, useModelsConfig } from "./use-models-config"
import { Ultracode } from "../../../icons/gora"
import {
  clampReasoningLevel,
  hasReasoningChoice,
  isReasoningLevel,
  levelForEffort,
  reasoningLevelLabel,
  ultraKeepsLevel,
  modelEffortLabel,
  MODEL_EFFORTS,
  modelPurposeLabel,
  MODEL_PURPOSES,
  type ModelCatalog,
  type ModelChoice,
  type ModelEffort,
  type ModelPurpose,
  type ReasoningCapability,
  type ReasoningLevel,
} from "../../../../shared/model-config"
import type { Translate } from "../../../../shared/i18n"
import { defaultModelLabel, describeChoice, purposeSourceLine, purposeStatus, purposeUnsupported } from "./purpose-line"

const effortHintKey = (effort: ModelEffort) => `settings.models.effortHints.${effort}`

/**
 * Settings → AI → Models: the one place for model choice.
 * By default (shared by this Mac and the phone), per purpose, and how a
 * single chat overrides it from the composer.
 */
export function ModelsSettingsPane({ open }: { open?: boolean } = {}) {
  const t = useT()
  const { config, effective, catalog, catalogQuery, isLoading, save, saving } = useModelsConfig()
  const { profileKey } = useRuntimeTarget()
  if (isLoading || !config) return <p className="text-meta text-muted-foreground">{t("settings.models.loading")}</p>
  const def = config.default
  const ownCount = MODEL_PURPOSES.filter((purpose) => config.purposes[purpose]).length
  const hubDown = Boolean(def && effective?.hub.source === "default" && effective.hub.usable === false)
  const tasksDown = Boolean(def && effective?.tasks.source === "default" && effective.tasks.usable === false)
  // One warning for the default itself (the reason once, a link to Connections); rows that follow it say only what they use instead.
  const defaultReason = (hubDown ? effective?.hub.reason : tasksDown ? effective?.tasks.reason : null) ?? t("settings.models.purposeLine.notWorking")
  // The editor already prints the reason when its provider is missing or off in the catalog: then only the consequence follows.
  const defProvider = def ? catalog?.providers.find((p) => p.id === def.provider) : null
  const editorSaysReason = Boolean(def && catalog && (!defProvider || !defProvider.available))
  const defaultNotes = !(hubDown || tasksDown) || (editorSaysReason && !hubDown) ? null
    : <Note tone="warning">{editorSaysReason ? t("settings.models.default.hubMeanwhile") : <><Linked text={defaultReason} />{hubDown ? `. ${t("settings.models.default.hubMeanwhile")}` : ""}</>}</Note>
  return (
    <div className="models-pane" data-settings-section="models">
      <section className="settings-section">
        <div className="settings-group models-group">
          {def ? (
            <ChoiceEditor
              label={t("settings.models.default.title")} info={t("settings.models.default.description")}
              choice={def} catalog={catalog} purpose={null} disabled={saving} onChange={(choice) => void save({ default: choice })}
              notes={defaultNotes}
            />
          ) : (
            <ModelRow
              label={t("settings.models.default.title")} info={t("settings.models.default.description")} title
              end={<><span className="models-ghost-text">{t("settings.models.default.notSet")}</span><FirstChoice catalog={catalog} disabled={saving} onPick={(choice) => void save({ default: choice })} /></>}
            />
          )}
        </div>
        <CatalogStatus catalog={catalog} loading={catalogQuery.isLoading} error={catalogQuery.error?.message ?? null} onRetry={() => void catalogQuery.refetch()} />
      </section>

      <SettingsDisclosure id="exceptions" title={`${t("settings.models.purposes.title")}${ownCount ? ` · ${ownCount}` : ""}`} info={t("settings.models.purposes.description")} open={Boolean(open) || ownCount > 0}>
        <div className="models-pane">
          <div className="settings-group models-group">
            {MODEL_PURPOSES.map((purpose) => {
              const own = config.purposes[purpose] ?? null
              const resolved = effective?.[purpose]
              const status = purposeStatus(purpose, resolved)
              const label = modelPurposeLabel(purpose, t)
              if (own) {
                return <ChoiceEditor
                  key={purpose} label={label.title} info={label.detail}
                  choice={own} catalog={catalog} purpose={purpose} disabled={saving} onChange={(choice) => void save({ purposes: { [purpose]: choice } })}
                  end={<IconAction label={t("settings.models.purposes.asDefault")} size="sm" disabled={saving} onClick={() => void save({ purposes: { [purpose]: null } })}><X aria-hidden="true" className="h-4 w-4" /></IconAction>}
                  notes={<>
                    {resolved?.usable === false && resolved.fallback ? <Note tone="warning">{t("settings.models.purposes.willUse", { fallback: resolved.fallback })}</Note> : null}
                    {status.note ? <Note>{status.note}</Note> : null}
                  </>}
                />
              }
              const line = purposeSourceLine(purpose, resolved, catalog)
              // Following a default that can't run: the default row has the reason; here only what runs instead.
              const inheritsDown = resolved?.source === "default" && resolved.usable === false
              const warning = inheritsDown ? (resolved?.fallback ? t("settings.models.purposes.willUse", { fallback: resolved.fallback }) : null) : status.warning
              return <ModelRow
                key={purpose} label={label.title} info={label.detail}
                end={<>
                  <span className="models-ghost-text" data-purpose-line={purpose} title={line}>{line}</span>
                  <Button
                    variant="outline" size="sm" disabled={saving || !(def ?? firstChoice(catalog))}
                    onClick={() => { const base = def ?? firstChoice(catalog); if (base) void save({ purposes: { [purpose]: fitChoice(base, catalog, purpose) } }) }}
                  >{t("settings.models.purposes.differentModel")}</Button>
                </>}
                notes={<>
                  {warning ? <Note tone="warning">{warning}</Note> : null}
                  {status.note ? <Note>{status.note}</Note> : null}
                </>}
              />
            })}
          </div>
        </div>
      </SettingsDisclosure>

      <SettingsSection id="helpers" title={t("settings.content.panes.helpers.title")} description={t("settings.content.panes.helpers.description")}>
        <div className="models-pane">
          <SubagentDefaults key={profileKey ?? getProfileKey()} profileKey={profileKey ?? getProfileKey()} />
          <SubagentRouting key={`routing:${profileKey ?? getProfileKey()}`} />
        </div>
      </SettingsSection>
    </div>
  )
}

/** A reason that names «Подключения» (the server's own wording): that word opens Providers → Connections. */
function Linked({ text }: { text: string }) {
  const found = /^([\s\S]*?[«“])([^»”]*)([»”][\s\S]*)$/.exec(text)
  // i18n-ignore: matches the server's own reason text, not interface text
  if (!found || !/подключени|connections/i.test(found[2]!)) return <>{text}</>
  const open = () => void import("../settings-state").then(({ openSettingsRouteAtom }) => appStore.set(openSettingsRouteAtom, { group: "ai", section: "providers", anchor: "connections" }))
  return <>{found[1]}<button type="button" className="underline underline-offset-2 hover:text-foreground" onClick={open}>{found[2]}</button>{found[3]}</>
}

/** A choice that suits the purpose (a local model can't take project tasks; some engines have no analytics). */
function fitChoice(choice: ModelChoice, catalog: ModelCatalog | null, purpose: ModelPurpose): ModelChoice {
  const provider = catalog?.providers.find((p) => p.id === choice.provider)
  if (!catalog || !provider || provider.purposes.includes(purpose)) return choice
  const fallback = catalog.providers.find((p) => p.available && p.purposes.includes(purpose))
  return fallback ? { provider: fallback.id, model: firstModel(fallback), effort: choice.effort } : choice
}

function firstChoice(catalog: ModelCatalog | null): ModelChoice | null {
  const first = catalog?.providers.find((p) => p.available)
  return first ? { provider: first.id, model: firstModel(first), effort: "normal" } : null
}

/** A local connection starts on its own default model; others on their first one. */
function firstModel(provider: ModelCatalog["providers"][number]): string | null {
  return provider.defaultModel ?? provider.models[0]?.id ?? null
}

function FirstChoice({ catalog, disabled, onPick }: { catalog: ModelCatalog | null; disabled: boolean; onPick: (choice: ModelChoice) => void }) {
  const t = useT()
  const first = firstChoice(catalog)
  return (
    <div>
      <Button size="sm" disabled={disabled || !first} onClick={() => first && onPick(first)}>
        {t("settings.models.default.pick")}
      </Button>
    </div>
  )
}

function ChoiceEditor({ choice, catalog, purpose, disabled, onChange, label, info, end, notes }: {
  choice: ModelChoice; catalog: ModelCatalog | null; purpose: ModelPurpose | null; disabled: boolean; onChange: (choice: ModelChoice) => void
  label: React.ReactNode; info?: string; end?: React.ReactNode; notes?: React.ReactNode
}) {
  const t = useT()
  const providers = catalog?.providers ?? []
  const provider = providers.find((p) => p.id === choice.provider)
  const model = provider?.models.find((m) => m.id === choice.model) ?? null
  const providerLabel = provider?.label ?? choice.provider
  const usable = (p: (typeof providers)[number]) => p.available && (!purpose || p.purposes.includes(purpose))
  const missing = Boolean(catalog && choice.model && provider?.available && !model)
  const reason = !catalog ? null
    : !provider ? t("settings.models.choice.providerGone")
    : !provider.available ? unavailableReason(provider)
    : purpose && !provider.purposes.includes(purpose) ? purposeUnsupported(purpose, provider)
    : missing ? t("settings.models.choice.modelGone")
    : null
  const models = useMemo(() => provider?.models ?? [], [provider])
  const fallbackModel = defaultModelLabel(provider)
  const modelName = model?.name ?? (choice.model ? describeChoice(choice, catalog).split(" · ")[0] : fallbackModel.title)
  const local = provider?.kind === "local"
  // «Модель по умолчанию» of a provider that names it (Kimi): the levels of the model it then runs.
  const ownDefault = !choice.model && provider?.ownDefaultModel ? provider.models.find((m) => m.id === provider.ownDefaultModel) ?? null : null
  const capability = (model ?? ownDefault)?.reasoning ?? null
  // One select (a local connection with one model): it sits on the label row, like the ceiling rows, not on a line of its own.
  const solo = local && models.length <= 1 && !(capability && hasReasoningChoice(capability))
  const providerSelect = (
        <Select
          value={choice.provider}
          disabled={disabled}
          onValueChange={(id) => {
            const next = providers.find((p) => p.id === id)
            onChange({ provider: id, model: next ? firstModel(next) : null, effort: choice.effort })
          }}
        >
          <SelectTrigger aria-label={t("settings.models.choice.providerAria")} className={solo ? "w-[240px] px-2" : "px-2"} title={providerLabel}><span className="text-meta">{providerLabel}</span></SelectTrigger>
          <SelectContent>
            {providers.map((p) => (
              <SelectItem key={p.id} value={p.id} disabled={!usable(p)}>
                <span className="flex flex-col">
                  <span>{p.label}</span>
                  {!usable(p) && <span className="text-meta text-muted-foreground">{p.available && purpose ? purposeUnsupported(purpose, p) : unavailableReason(p)}</span>}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
  )
  const controls = solo ? null : (
      <div className="models-controls">
        {providerSelect}
        {local && models.length <= 1 ? null : <Select
          value={choice.model ?? "__default"}
          disabled={disabled || !provider?.available}
          onValueChange={(id) => {
            // A level the next model doesn't have falls to its nearest one (or the model's default).
            const nextModel = id === "__default" ? null : id
            const nextCapability = provider?.models.find((m) => m.id === (nextModel ?? provider.ownDefaultModel))?.reasoning ?? null
            onChange(withLevel({ ...choice, model: nextModel }, choice.level ? clampReasoningLevel(choice.level, nextCapability) : null, Boolean(choice.ultra && nextCapability?.ultra)))
          }}
        >
          <SelectTrigger aria-label={t("settings.models.choice.modelAria")} className="px-2" title={modelName}>
            <span className="truncate text-meta">{modelName}</span>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="__default">
              <span className="flex flex-col"><span>{fallbackModel.title}</span><span className="text-meta text-muted-foreground">{fallbackModel.hint}</span></span>
            </SelectItem>
            {models.map((m) => (
              <SelectItem key={m.id} value={m.id}>
                <span className="flex flex-col"><span>{m.name}</span><span className="text-meta text-muted-foreground">{m.blurb}</span></span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>}
        {capability && hasReasoningChoice(capability) ? (
          <div className="models-level"><LevelEditor choice={choice} capability={capability} disabled={disabled} onChange={onChange} /></div>
        ) : !local && <div className="models-level"><SegmentedControl
          aria-label={t("settings.models.choice.effortAria")}
          size="sm"
          value={choice.effort}
          disabled={disabled}
          options={MODEL_EFFORTS.map((effort) => ({ value: effort, label: modelEffortLabel(effort, t), title: t(effortHintKey(effort)) }))}
          onChange={(effort) => effort !== choice.effort && onChange(withLevel({ ...choice, effort }, null, false))}
        /></div>}
      </div>
  )
  return <ModelRow label={label} info={info} title={purpose === null} end={solo ? <>{providerSelect}{end}</> : end} controls={controls} notes={<>{reason ? <Note tone="warning"><Linked text={reason} /></Note> : null}{notes}</>} />
}

/** A choice with a concrete level (null: the model's own default) and «Ультракод»; `effort` follows for older clients. */
function withLevel(choice: ModelChoice, level: ReasoningLevel | null, ultra: boolean, options: { resetEffort?: boolean } = {}): ModelChoice {
  const rest: ModelChoice = { ...choice }
  delete rest.level
  delete rest.ultra
  const effort = level ? effortOfLevel(level) : options.resetEffort ? "normal" : choice.effort
  return { ...rest, effort, ...(level ? { level } : {}), ...(ultra ? { ultra: true } : {}) }
}

/**
 * The level a choice runs at on this model: its own, else its abstract effort mapped, else the
 * model's default. Under «Ультракод» only an explicit level counts (none: the mode's own level).
 */
function shownLevel(choice: ModelChoice, capability: ReasoningCapability): ReasoningLevel | null {
  if (choice.ultra && capability.ultra) return choice.level ? clampReasoningLevel(choice.level, capability) : null
  const level = choice.level ? clampReasoningLevel(choice.level, capability) : levelForEffort(choice.effort, capability)
  return level ?? capability.defaultLevel
}

function ultraHint(provider: string, capability: ReasoningCapability, t: Translate): string {
  if (capability.ultra === "fanout") return t("shared.model.ultra.fanout")
  return provider === "claude-code" ? t("shared.model.ultra.claudeNative") : provider === "codex" ? t("shared.model.ultra.codexNative") : t("shared.model.ultra.native")
}

/**
 * Settings → Модели: the levels the chosen model really has (as in the
 * composer) and «Ультракод» where it maps to something real. Under
 * «Ультракод» the level stays a real choice where the mode runs at it
 * (Claude's ultracode, Gora's fan-out; «По умолчанию» = the mode's own
 * level) and is locked where the mode is its own level (a Codex `[ultra]` id).
 */
function LevelEditor({ choice, capability, disabled, onChange }: { choice: ModelChoice; capability: ReasoningCapability; disabled: boolean; onChange: (choice: ModelChoice) => void }) {
  const t = useT()
  const ultraOn = Boolean(choice.ultra && capability.ultra)
  const levelLocked = ultraOn && !ultraKeepsLevel(choice.provider, capability)
  const current = shownLevel(choice, capability)
  const options = capability.levels
  const value = current && options.includes(current) ? current : "__default"
  return (
    <>
      <Select
        value={levelLocked ? "__default" : value}
        disabled={disabled || levelLocked}
        onValueChange={(next) => {
          // The model's default is stored as «no level» — but under «Ультракод» no level means the
          // mode's own one, so a picked level is kept as is there.
          const level = isReasoningLevel(next) && (ultraOn || next !== capability.defaultLevel) ? next : null
          onChange(withLevel(choice, level, ultraOn, { resetEffort: true }))
        }}
      >
        <SelectTrigger aria-label={t("settings.models.choice.levelAria")} className="px-2" data-level-editor="" title={levelLocked ? t("shared.model.ultra.codexNative") : undefined}>
          <span className="text-meta">{levelLocked ? t("shared.model.ultra.label") : reasoningLevelLabel(value === "__default" ? null : value)}</span>
        </SelectTrigger>
        <SelectContent>
          {(!capability.defaultLevel || ultraOn) && <SelectItem value="__default">{reasoningLevelLabel(null)}</SelectItem>}
          {options.map((level) => (
            <SelectItem key={level} value={level}>
              {reasoningLevelLabel(level)}{level === capability.defaultLevel && !ultraOn ? ` · ${t("chat.modelSelector.reasoningDefault")}` : ""}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {capability.ultra && (
        <label className="flex items-center gap-2 text-meta" title={ultraHint(choice.provider, capability, t)}>
          <Switch
            aria-label={t("settings.models.choice.ultraAria")}
            checked={ultraOn}
            disabled={disabled}
            onCheckedChange={(on) => {
              // Turning it off: a level equal to the model's default goes back to «no level».
              const level = choice.level ?? null
              onChange(withLevel(choice, !on && level === capability.defaultLevel ? null : level, on))
            }}
          />
          <Ultracode className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          {t("shared.model.ultra.label")}
        </label>
      )}
    </>
  )
}

/** Why a provider can't be used right now (a local connection: its server did not answer). */
function unavailableReason(provider: ModelCatalog["providers"][number]): string | null {
  return provider.reason
}

function CatalogStatus({ catalog, loading, error, onRetry }: { catalog: ModelCatalog | null; loading: boolean; error: string | null; onRetry: () => void }) {
  const t = useT()
  if (loading && !catalog) return <p className="text-meta text-muted-foreground">{t("settings.models.catalog.loading")}</p>
  if (error && !catalog) return <p className="text-meta text-muted-foreground">{t("settings.models.catalog.failed")} <button type="button" className="text-foreground underline underline-offset-2" onClick={onRetry}>{t("common.retry")}</button></p>
  // Providers that are not connected are listed on «Провайдеры», not repeated here.
  return null
}
