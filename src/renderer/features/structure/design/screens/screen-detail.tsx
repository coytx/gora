"use client"

import { useMemo, useState } from "react"
import { AlertTriangle, Check, Loader2, Lock } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { trpc } from "../../../../lib/trpc"
import { cn } from "../../../../lib/utils"
import { SCREEN_STATES, stateCovered, type DesignState, type ScreenAction } from "../../../../../shared/design"
import { serverCardOf } from "../../../../../shared/design-links"
import { regionOfAction } from "../../../../../shared/design-sketch"
import { DetailPanel, type DetailSection } from "../../canvas"
import { PinMarker } from "../../canvas/pins"
import { STRUCTURE_POLL, useStructurePollOptions } from "../../structure-poll"
import { useDesignSnapshot } from "../../use-design-snapshot"
import { impactSection } from "../build/impact-section"
import { useDesignLinks } from "../links/use-design-links"
import type { DesignModeDetailProps } from "../registry"
import { useDesignScan } from "../use-design-scan"
import { PreviewButton } from "./preview-button"
import { SketchSvg, type SketchPin } from "./sketch-svg"
import { StateDots } from "./screen-card"
import { driftOfScreen, type ScreenNodeData } from "./screens-model"
import { UxApproval } from "./ux-approval"

const mono = "break-all font-mono text-meta"

function StateRow({ id, state }: { id: string; state: DesignState | undefined }) {
  const t = useT()
  const described = state ? stateCovered([state], id) : false
  const notNeeded = !!state?.notNeeded
  return (
    <li className="flex min-w-0 items-start gap-2 py-0.5" data-testid="screen-detail-state" data-state={id} data-status={notNeeded && described ? "notNeeded" : described ? "described" : "missing"}>
      <span className={cn("mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full", described ? (notNeeded ? "bg-muted-foreground/40" : "bg-foreground/60") : "border border-amber-500")} />
      <span className="flex min-w-0 flex-col">
        <span className="text-body text-foreground">{t(`structure.designScreens.detail.state.${id}`)}</span>
        {described ? (
          <span className="break-words text-meta text-muted-foreground">{notNeeded ? t("structure.designScreens.detail.notNeeded", { reason: state!.notNeeded }) : state?.note ?? ""}</span>
        ) : (
          <span className="text-meta text-amber-700 dark:text-amber-400">{t("structure.designScreens.detail.stateMissing")}</span>
        )}
      </span>
    </li>
  )
}

/** The binding of an action in words: where a transition goes, what a change calls, why a local action needs no request. */
function Binding({ action, nameOf }: { action: ScreenAction; nameOf: (key: string) => string }) {
  const t = useT()
  if (action.kind === "navigate") return <span className="min-w-0 break-words text-meta text-foreground" data-testid="screen-action-binding" data-kind="navigate">{t("structure.designScreens.detail.goes", { screen: nameOf(action.to!) })}</span>
  if (action.kind === "mutate") {
    return (
      <span className="flex min-w-0 flex-col gap-0.5" data-testid="screen-action-binding" data-kind="mutate">
        <span className={cn(mono, "text-foreground")}>{action.calls!.replace(/^endpoint:/, "")}{action.planned ? <span className="ml-1.5 rounded-full bg-foreground/[0.06] px-1.5 font-sans text-[10.5px] text-muted-foreground">{t("structure.designScreens.detail.planned")}</span> : null}</span>
        {action.onSuccess ? <span className="break-words text-meta text-muted-foreground">{t("structure.designScreens.detail.onSuccess", { text: action.onSuccess })}</span> : null}
        {action.onError ? <span className="break-words text-meta text-muted-foreground">{t("structure.designScreens.detail.onError", { text: action.onError })}</span> : null}
      </span>
    )
  }
  return <span className="min-w-0 break-words text-meta text-muted-foreground" data-testid="screen-action-binding" data-kind="local">{t("structure.designScreens.detail.local", { reason: action.localReason ?? "" })}</span>
}

/**
 * The panel of a picked screen on the shared `DetailPanel` shell: its sketch with numbered pins, the button that shows its
 * route in the project preview, the UX-schema approval, then purpose, states, the table of actions with their bindings,
 * data it reads, components, deviations of the code from the schema (the code scan) and the journeys it is in. The number of
 * an action is its place in the screen's list: the same number the arrow on the map and the pin carry.
 */
export function ScreenDetail({ projectId, selectedKey, onClose, chatId, onSelectKey, onOpenServer }: DesignModeDetailProps) {
  const t = useT()
  const [activePin, setActivePin] = useState<string | null>(null)
  const query = trpc.design.screen.useQuery({ projectId, key: selectedKey }, useStructurePollOptions(STRUCTURE_POLL.get))
  const design = useDesignSnapshot(projectId)
  const { scan, empty: scanEmpty } = useDesignScan(projectId)
  const { index: links } = useDesignLinks(projectId)
  const screen = query.data?.screen
  const row = design.data?.overview.screens.find((s) => s.key === selectedKey)
  const names = useMemo(() => new Map((design.data?.overview.screens ?? []).map((s) => [s.key, s.name])), [design.data])
  const nameOf = (key: string) => names.get(key) ?? key.replace(/^screen:/, "")
  const regions = useMemo(() => (screen?.regions ?? []).map((r) => ({ id: r.id, label: r.label, uses: [...r.uses] })), [screen])
  const pins: SketchPin[] = useMemo(() => (screen?.actions ?? []).map((a, i) => ({ n: i + 1, id: a.id, region: a.region ?? regionOfAction(regions, { id: a.id, label: a.label, kind: a.kind }) })), [screen, regions])
  // the tab already puts this panel in its frame (beside the canvas, or under it): the shell's own frame only fills it
  const wrap = (children: React.ReactNode) => <div className="flex min-h-0 min-w-0 flex-1 flex-col [&>div]:max-h-none [&>div]:w-full [&>div]:flex-1 [&>div]:bg-transparent" data-testid="screen-detail-root">{children}</div>

  if (!screen) {
    return wrap(
      <div className="flex min-h-[120px] flex-1 items-center justify-center p-4" data-testid="screen-detail-loading">
        {query.isError ? <p className="text-meta text-muted-foreground">{t("structure.designScreens.detail.gone")}</p> : <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />}
      </div>,
    )
  }

  const drift = driftOfScreen(scan, selectedKey)
  const used = new Set(query.data!.components.map((c) => c.key))
  const usedKeys = [...new Set(screen.regions.flatMap((r) => r.uses))]
  const title = screen.name ?? row?.name ?? nameOf(selectedKey)

  const sections: DetailSection[] = [
    { id: "purpose", title: t("structure.designScreens.detail.purpose"), body: <p className="break-words text-body text-foreground" data-testid="screen-detail-purpose">{screen.purpose}</p> },
    {
      id: "states",
      title: t("structure.designScreens.detail.states"),
      action: row ? <StateDots states={row.states as ScreenNodeData["states"]} /> : undefined,
      body: <ul className="flex flex-col">{SCREEN_STATES.map((id) => <StateRow key={id} id={id} state={screen.states.find((s) => s.id === id)} />)}</ul>,
    },
    {
      id: "actions",
      title: t("structure.designScreens.detail.actions"),
      action: <span className="text-meta tabular-nums text-muted-foreground">{t("structure.design.bound", { bound: row?.actions.bound ?? 0, total: screen.actions.length })}</span>,
      body: screen.actions.length === 0 ? (
        <p className="text-meta text-muted-foreground">{t("structure.designScreens.detail.noActions")}</p>
      ) : (
        <table className="w-full min-w-0 table-fixed border-collapse text-left" data-testid="screen-actions">
          <tbody>
            {screen.actions.map((a, i) => (
              <tr key={a.id} className={cn("align-top", a.id === activePin && "bg-foreground/[0.05]")} data-testid="screen-action-row" data-action={a.id} onMouseEnter={() => setActivePin(a.id)} onMouseLeave={() => setActivePin(null)}>
                <td className="w-6 py-1 pl-1 pr-1"><PinMarker n={i + 1} active={a.id === activePin} /></td>
                <td className="w-[38%] break-words py-1 pr-2 text-body text-foreground">{a.label ?? a.id}<span className="block text-[10.5px] text-muted-foreground">{t(`structure.designScreens.detail.kind.${a.kind}`)}</span></td>
                <td className="py-1 pr-1"><Binding action={a} nameOf={nameOf} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      ),
    },
    ...(screen.data.length > 0
      ? [{
          id: "data",
          title: t("structure.designScreens.detail.data"),
          body: (
            <ul className="flex flex-col gap-0.5">
              {screen.data.map((d) => (
                <li key={d.id} className={cn(mono, "text-foreground")} data-testid="screen-detail-read">
                  {d.reads.replace(/^endpoint:/, "")}
                  {d.planned ? <span className="ml-1.5 rounded-full bg-foreground/[0.06] px-1.5 font-sans text-[10.5px] text-muted-foreground">{t("structure.designScreens.detail.planned")}</span> : null}
                </li>
              ))}
            </ul>
          ),
        } satisfies DetailSection]
      : []),
    {
      id: "components",
      title: t("structure.designScreens.detail.components"),
      body: usedKeys.length === 0 ? (
        <p className="text-meta text-muted-foreground">{t("structure.designScreens.detail.noComponents")}</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {usedKeys.map((key) => {
            const found = query.data!.components.find((c) => c.key === key)
            return (
              <li key={key} className="flex min-w-0 items-center gap-2 text-body" data-testid="screen-detail-component" data-key={key}>
                <span className="min-w-0 flex-1 truncate text-foreground">{found?.name ?? key.replace(/^component:/, "")}</span>
                {used.has(key) ? <span className="flex-shrink-0 text-meta tabular-nums text-muted-foreground">{t("structure.design.states", { count: found?.states.length ?? 0 })}</span> : <span className="flex flex-shrink-0 items-center gap-1 text-meta text-amber-700 dark:text-amber-400"><AlertTriangle className="h-3 w-3" />{t("structure.designScreens.detail.componentMissing")}</span>}
              </li>
            )
          })}
        </ul>
      ),
    },
    {
      id: "drift",
      title: t("structure.designScreens.detail.deviations"),
      action: drift.length > 0 ? <span className="text-meta tabular-nums text-amber-700 dark:text-amber-400">{drift.length}</span> : undefined,
      body: scanEmpty ? (
        <p className="text-meta text-muted-foreground" data-testid="screen-detail-noscan">{t("structure.designScreens.detail.noScan")}</p>
      ) : drift.length === 0 ? (
        <p className="flex items-center gap-1 text-meta text-muted-foreground" data-testid="screen-detail-nodrift"><Check className="h-3 w-3" />{t("structure.designScreens.detail.noDrift")}</p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {drift.map((d) => (
            <li key={d.id} className="flex min-w-0 flex-col gap-0.5" data-testid="screen-detail-drift" data-status={d.status}>
              <span className="text-body text-foreground">{t(`structure.designScreens.drift.${d.status}`)}{d.probable ? <span className="ml-1.5 text-meta text-muted-foreground">{t("structure.designScreens.detail.probable")}</span> : null}</span>
              <span className="break-words text-meta text-muted-foreground">{d.message}</span>
              {d.where ? <span className={cn(mono, "text-muted-foreground")}>{d.where.file}{d.where.line ? `:${d.where.line}` : ""}</span> : null}
            </li>
          ))}
        </ul>
      ),
    },
    ...(query.data!.journeys.length > 0
      ? [{
          id: "journeys",
          title: t("structure.designScreens.detail.journeys"),
          body: <ul className="flex flex-col gap-0.5">{query.data!.journeys.map((j) => <li key={j.key} className="text-body text-foreground" data-testid="screen-detail-journey">{j.name}</li>)}</ul>,
        } satisfies DetailSection]
      : []),
  ]

  // what a change of this screen touches: other screens are picked on the map, requests and tables open their cards in the server layer
  const impact = impactSection({
    projectId, subject: selectedKey, title: t("structure.designBuild.impact.title"), onSelectKey,
    canSelect: (key) => names.has(key), nameOf: (key) => names.get(key) ?? links.requests.get(key)?.label ?? links.tables.get(key)?.name,
    onOpenServer, serverKeyOf: (key) => serverCardOf(links, key),
  })
  if (impact) sections.push(impact)

  return wrap(
    <DetailPanel
      testId="screen-detail"
      title={title}
      subtitle={screen.route}
      onClose={onClose}
      badge={
        <>
          <span className={cn("rounded-full px-1.5 text-[10.5px] leading-4", row?.built ? "bg-foreground/[0.08] text-foreground" : "bg-foreground/[0.05] text-muted-foreground")} data-testid="screen-detail-built">{t(row?.built ? "structure.designScreens.detail.built" : "structure.designScreens.detail.unbuilt")}</span>
          {row?.claimedBy ? <span className="flex items-center gap-1 text-meta text-muted-foreground" title={t("structure.design.claimedBy", { who: row.claimedBy })}><Lock className="h-3 w-3" />{row.claimedBy}</span> : null}
        </>
      }
      header={
        <div className="flex min-w-0 flex-col gap-2">
          <SketchSvg regions={regions} pins={pins} activePin={activePin} onPickPin={(id) => setActivePin((cur) => (cur === id ? null : id))} fit="width" className="mx-auto w-full max-w-[340px] rounded-md border border-foreground/10 bg-background p-1.5" />
          {pins.length > 0 ? <p className="text-[10.5px] text-muted-foreground">{t("structure.designScreens.detail.pinsHint")}</p> : null}
          <PreviewButton chatId={chatId} route={screen.route} />
        </div>
      }
      sections={sections}
      footer={design.data ? <UxApproval projectId={projectId} stage={design.data.stages.ux} blocking={design.data.blocking} className="border-t border-foreground/10 pt-2" /> : undefined}
    />,
  )
}
