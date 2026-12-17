"use client"

import "./status-bar.css"
import { Fragment, memo, type ReactNode } from "react"
import { useAtomValue } from "jotai"
import { toast } from "sonner"
import { Tooltip, TooltipContent, TooltipTrigger } from "../../components/ui/tooltip"
import { ProviderBrandMark } from "../../components/ui/provider-brand-mark"
import { Activity, BackgroundTasks, Cpu, Download, Globe, Plug, RefreshCw, Server, Terminal } from "../../icons/gora"
import { isFullscreenAtom, statusBarEnabledAtom } from "../../lib/atoms"
import { useLocale, useT } from "../../lib/i18n"
import { isServerTargetBlocked, useRuntimeTarget, type RuntimeTargetStatus } from "../../lib/runtime-target"
import { trpc } from "../../lib/trpc"
import { brandFromText, monogramOf } from "../../../shared/provider-brands"
import { formatMemory, formatStatusSegment, memoryTone, pidsTone, statusLimitItems, type StatusLimitItem, type SystemStatus } from "../../../shared/status-bar"
import { isWindowCurrent, type ProviderLimits } from "../../../shared/usage-limits"
import { formatCredits, formatFreshness, formatLimitDuration, formatLimitMoment, formatWindowLine, type LimitFormatOptions } from "../../../shared/usage-limits-format"
import { openLimitsSettings, useNow, useUsageLimits } from "../limits/use-usage-limits"
import { MacStatusItem } from "../mac-executor/mac-status"
import { openConnectionSettings, openLocalModelsSettings, openMcpSettings, openProxySettings, openServersSettings, openTaskBoard, openTerminals } from "./status-bar-actions"

/** How often the right side asks `system.status`. React Query pauses the interval while the window is hidden. */
export const SYSTEM_STATUS_POLL_MS = 20_000

export type LinkState = "local" | "connected" | "reconnecting" | "offline"

/** The server link as the bar's dot shows it: a link that retries by itself is «reconnecting», anything else that is not connected is «offline». */
export function linkStateOf(target: RuntimeTargetStatus | null): LinkState {
  if (!target) return "offline"
  if (target.kind === "local" || target.status === "local") return "local"
  if (target.status === "connected") return "connected"
  if (target.status === "connecting" || (target.status === "offline" && target.reconnect)) return "reconnecting"
  return "offline"
}

function Item({ tip, children, ...button }: { tip: ReactNode; children: ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement> & Record<`data-${string}`, string | undefined>) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <button type="button" className="gora-sbar-item" {...button}>{children}</button>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6} className="max-w-[300px]">
        <div className="flex flex-col gap-0.5 text-meta">{tip}</div>
      </TooltipContent>
    </Tooltip>
  )
}

const Title = ({ children }: { children: ReactNode }) => <p className="font-medium text-foreground">{children}</p>
const Line = ({ children }: { children: ReactNode }) => <p className="text-muted-foreground">{children}</p>

/** Notes that explain why the numbers are missing or old. */
const EXPLAINED_NOTES = new Set(["percent-unavailable", "token-expired", "error", "no-data"])

function LimitTip({ entry, item, options }: { entry: ProviderLimits | undefined; item: StatusLimitItem; options: LimitFormatOptions }) {
  const { t } = options
  const windows = entry?.windows.filter((window) => isWindowCurrent(window, options.now) && (window.usedPercent != null || window.resetsAt != null || window.exhausted)) ?? []
  return (
    <>
      <Title>{t("limits.indicator.title", { provider: item.label })}</Title>
      {entry?.blockedUntil != null && item.blocked && (
        <p className="text-destructive">{entry.blockedUntil ? t("limits.page.blocked", { moment: formatLimitMoment(entry.blockedUntil, options) }) : t("limits.page.blockedUnknown")}</p>
      )}
      {windows.map((window) => <Line key={window.id}>{formatWindowLine(window, options)}</Line>)}
      {entry?.credits && <Line>{formatCredits(entry.credits, options)}</Line>}
      {item.note && EXPLAINED_NOTES.has(item.note)
        ? <Line>{t(`limits.page.note.${item.note}`)}</Line>
        : item.percentUnknown && <Line>{t("shell.statusBar.limits.percentUnknown")}</Line>}
      {entry?.updatedAt != null && <Line>{formatFreshness(entry.updatedAt, options)}</Line>}
      <Line>{t("limits.indicator.more")}</Line>
    </>
  )
}

/** Left: every provider's limits («42% 2ч 48м · 59% 4д 6ч») and the refresh button. */
const LimitsSide = memo(function LimitsSide() {
  const t = useT()
  const locale = useLocale()
  const now = useNow()
  const utils = trpc.useUtils()
  const { data } = useUsageLimits()
  const refresh = trpc.limits.refresh.useMutation({
    onSuccess: (overview) => utils.limits.overview.setData(undefined, overview),
    onError: () => toast.error(t("limits.page.refreshFailed")),
  })
  const items = statusLimitItems(data, now)
  if (items.length === 0) return null
  const options: LimitFormatOptions = { t, locale, now }
  return (
    <div className="gora-sbar-side" data-side="limits">
      {items.map((item) => {
        const brand = brandFromText(item.family, item.label)
        const texts = item.segments.map((segment) => formatStatusSegment(segment, now, t))
        return (
          <Item
            key={item.key}
            data-item="limit"
            data-limit={item.key}
            data-tone={item.tone}
            onClick={openLimitsSettings}
            aria-label={t("shell.statusBar.limits.label", { provider: item.label, value: texts.join(", ") })}
            tip={<LimitTip entry={data?.providers.find((entry) => entry.key === item.key)} item={item} options={options} />}
          >
            <span className="gora-sbar-brand" aria-hidden="true">{brand ? <ProviderBrandMark brand={brand} /> : monogramOf(item.label)}</span>
            <span className="gora-sbar-meter" aria-hidden="true"><span style={{ width: `${item.barPercent == null ? 0 : Math.max(4, Math.min(100, item.barPercent))}%` }} /></span>
            <span className="gora-sbar-text">
              {item.segments.map((segment, index) => (
                <Fragment key={segment.id}>
                  {index > 0 && <span className="gora-sbar-sep" aria-hidden="true">{" · "}</span>}
                  <span data-tone={segment.tone}>{texts[index]}</span>
                </Fragment>
              ))}
            </span>
          </Item>
        )
      })}
      <Item
        data-item="refresh"
        data-busy={refresh.isPending ? "" : undefined}
        disabled={refresh.isPending}
        onClick={() => refresh.mutate()}
        aria-label={t("shell.statusBar.limits.refresh")}
        tip={<Line>{refresh.isPending ? t("limits.page.refreshing") : t("shell.statusBar.limits.refresh")}</Line>}
      >
        <RefreshCw aria-hidden="true" />
      </Item>
    </div>
  )
})

function LinkItem({ target }: { target: RuntimeTargetStatus | null }) {
  const t = useT()
  const state = linkStateOf(target)
  const host = target?.sshHost ?? null
  return (
    <Item
      data-item="link"
      data-link={state}
      onClick={openConnectionSettings}
      aria-label={t(`shell.statusBar.link.${state}.tip`)}
      tip={<><Title>{t(`shell.statusBar.link.${state}.tip`)}</Title>{host && state !== "local" && <Line>{host}</Line>}</>}
    >
      <span>{t(`shell.statusBar.link.${state}.label`)}</span>
      <span className="gora-sbar-dot" aria-hidden="true" />
    </Item>
  )
}

function SystemItems({ status, local }: { status: SystemStatus; local: boolean }) {
  const t = useT()
  const locale = useLocale()
  const now = useNow()
  const options: LimitFormatOptions = { t, locale, now }
  const { memory, runs, terminals, mcp, servers } = status
  const share = memory.heapLimit > 0 ? Math.round((memory.heapUsed / memory.heapLimit) * 100) : 0
  const tone = memoryTone(memory)
  const pids = status.processes?.pids
  const pidsLevel = pidsTone(pids)
  const eviction = status.processes?.lastEviction
  return (
    <>
      <Item
        data-item="runs"
        onClick={openTaskBoard}
        aria-label={t("shell.statusBar.runs.tip", { count: runs.active })}
        tip={<><Title>{runs.active > 0 ? t("shell.statusBar.runs.tip", { count: runs.active }) : t("shell.statusBar.runs.none")}</Title>{runs.subagents > 0 && <Line>{t("shell.statusBar.runs.subagents", { count: runs.subagents })}</Line>}<Line>{t("shell.statusBar.runs.open")}</Line></>}
      >
        <BackgroundTasks aria-hidden="true" />
        <span>{runs.active}</span>
      </Item>
      {terminals > 0 && (
        <Item data-item="terminals" onClick={openTerminals} aria-label={t("shell.statusBar.terminals.tip", { count: terminals })} tip={<Title>{t("shell.statusBar.terminals.tip", { count: terminals })}</Title>}>
          <Terminal aria-hidden="true" />
          <span>{terminals}</span>
        </Item>
      )}
      {mcp && mcp.total > 0 && (
        <Item
          data-item="mcp"
          onClick={openMcpSettings}
          aria-label={t("shell.statusBar.mcp.tip", { connected: mcp.connected.length, total: mcp.total })}
          tip={<><Title>{t("shell.statusBar.mcp.tip", { connected: mcp.connected.length, total: mcp.total })}</Title>{mcp.connected.length > 0 && <Line>{mcp.connected.join(", ")}</Line>}<Line>{t("shell.statusBar.mcp.checked", { moment: formatLimitMoment(mcp.checkedAt, options) })}</Line></>}
        >
          <Plug aria-hidden="true" />
          <span>{mcp.connected.length}</span>
        </Item>
      )}
      {servers && servers.total > 0 && (
        <Item
          data-item="servers"
          onClick={openServersSettings}
          aria-label={t("shell.statusBar.servers.tip", { count: servers.total })}
          tip={<><Title>{t("shell.statusBar.servers.tip", { count: servers.total })}</Title><Line>{servers.names.join(", ")}</Line><Line>{t("shell.statusBar.servers.reachable", { reachable: servers.reachable, total: servers.total })}</Line></>}
        >
          <Server aria-hidden="true" />
          <span>{servers.total}</span>
        </Item>
      )}
      {pids && pids.max !== null && (
        <Item
          data-item="pids"
          data-tone={pidsLevel}
          onClick={openTaskBoard}
          aria-label={t("shell.statusBar.pids.title")}
          tip={
            <>
              <Title>{t("shell.statusBar.pids.title")}</Title>
              <Line>{t("shell.statusBar.pids.usage", { current: pids.current, max: pids.max, percent: Math.round((pids.share ?? 0) * 100) })}</Line>
              {status.processes && status.processes.agent.devServers > 0 && <Line>{t("shell.statusBar.pids.agent", { servers: status.processes.agent.devServers, threads: status.processes.agent.threads })}</Line>}
              {pidsLevel !== "neutral" && <p className={pidsLevel === "critical" ? "text-destructive" : "text-warning"}>{t("shell.statusBar.pids.high")}</p>}
              {eviction && <Line>{t("shell.statusBar.pids.evicted", { reason: t(`shell.statusBar.pids.reason.${eviction.reason}`), what: eviction.cmd.slice(0, 60), moment: formatLimitMoment(eviction.at, options) })}</Line>}
            </>
          }
        >
          <Activity aria-hidden="true" />
          <span>{pids.current}/{pids.max}</span>
        </Item>
      )}
      {memory.heapUsed > 0 && (
        <Item
          data-item="memory"
          data-tone={tone}
          onClick={openConnectionSettings}
          aria-label={t(local ? "shell.statusBar.memory.titleLocal" : "shell.statusBar.memory.titleServer")}
          tip={
            <>
              <Title>{t(local ? "shell.statusBar.memory.titleLocal" : "shell.statusBar.memory.titleServer")}</Title>
              <Line>{t("shell.statusBar.memory.heap", { used: formatMemory(memory.heapUsed, options), limit: formatMemory(memory.heapLimit, options), percent: share })}</Line>
              <Line>{t("shell.statusBar.memory.rss", { value: formatMemory(memory.rss, options) })}</Line>
              {tone === "warning" && <p className="text-warning">{t("shell.statusBar.memory.high")}</p>}
              {status.uptimeSec > 0 && <Line>{t("shell.statusBar.memory.uptime", { duration: formatLimitDuration(status.uptimeSec * 1000, t) })}</Line>}
            </>
          }
        >
          <Cpu aria-hidden="true" />
          <span>{formatMemory(memory.heapUsed, options)}</span>
        </Item>
      )}
    </>
  )
}

/** A local model being installed: its name and progress; a click opens Settings → Локальные модели. */
function ModelInstallItem({ online }: { online: boolean }) {
  const t = useT()
  const { data } = trpc.localModels.installing.useQuery(undefined, { enabled: online, retry: false, refetchInterval: (query) => (query.state.data?.length ? 2_000 : 30_000) })
  const job = data?.[0]
  if (!job) return null
  const progress = job.progress
  const percent = progress && progress.total > 0 && (progress.phase === "downloading" || progress.phase === "verifying") ? Math.round((progress.bytes / progress.total) * 100) : null
  return (
    <Item tip={<Title>{t("localModels.sections.installed")}</Title>} onClick={openLocalModelsSettings} data-status-item="local-model">
      <Download aria-hidden="true" />
      <span>{percent === null ? t("localModels.chip.installingNoName") : t("localModels.chip.installing", { name: job.name, percent: String(percent) })}</span>
    </Item>
  )
}

/**
 * «Прокси / VDS» quick switch: shown once a proxy address is saved (or while the route is on). A click flips
 * «Весь исходящий трафик через VDS»; without an address it opens the settings page instead.
 */
function EgressItem({ online }: { online: boolean }) {
  const t = useT()
  const utils = trpc.useUtils()
  const { data } = trpc.egressProxy.status.useQuery(undefined, { enabled: online, staleTime: 10_000, refetchInterval: 20_000, retry: false })
  const toggle = trpc.egressProxy.setEnabled.useMutation({
    onSuccess: (next) => utils.egressProxy.status.setData(undefined, next),
    onError: () => toast.error(t("egress.errors.generic")),
  })
  if (!data || (!data.url && !data.enabled)) return null
  const on = data.active
  return (
    <Item
      data-item="egress"
      data-on={on ? "" : undefined}
      disabled={toggle.isPending}
      onClick={() => (data.url ? toggle.mutate({ enabled: !data.enabled }) : openProxySettings())}
      aria-label={t("egress.bar.toggle")}
      aria-pressed={on}
      tip={<>
        <Title>{on ? t("egress.bar.onTip") : t("egress.bar.offTip")}</Title>
        {data.lastIp && <Line>{t("egress.bar.ip", { ip: data.lastIp.ip })}</Line>}
        {data.runsBeforeSwitch.length > 0 && <Line>{t("egress.bar.before", { count: data.runsBeforeSwitch.length })}</Line>}
        {data.lastError && <p className="text-destructive">{data.lastError.message}</p>}
      </>}
    >
      <Globe aria-hidden="true" />
      <span>{t("egress.bar.label")}</span>
      <span className="gora-sbar-dot" aria-hidden="true" />
    </Item>
  )
}

/** Right: the runtime's state from one `system.status` query, and the server link. */
const SystemSide = memo(function SystemSide() {
  const { target } = useRuntimeTarget()
  const online = !isServerTargetBlocked(target)
  const { data } = trpc.system.status.useQuery(undefined, {
    enabled: online,
    staleTime: SYSTEM_STATUS_POLL_MS / 2,
    refetchInterval: SYSTEM_STATUS_POLL_MS,
    refetchIntervalInBackground: false,
    retry: false,
  })
  return (
    <div className="gora-sbar-side" data-side="system" data-stale={online ? undefined : ""}>
      <MacStatusItem />
      <ModelInstallItem online={online} />
      <EgressItem online={online} />
      {data && <SystemItems status={data} local={target?.kind === "local"} />}
      <LinkItem target={target} />
    </div>
  )
})

/**
 * The status bar on the stage, under the panels: the providers' usage limits on the left, the runtime's state on the
 * right (first of all «Mac · …» while the AI has access to this Mac). Off with Settings → Внешний вид → «Строка состояния»; not drawn in fullscreen.
 */
export function StatusBar() {
  const t = useT()
  const enabled = useAtomValue(statusBarEnabledAtom)
  const fullscreen = useAtomValue(isFullscreenAtom)
  if (!enabled || fullscreen === true) return null
  return (
    <footer className="gora-statusbar" data-status-bar aria-label={t("shell.statusBar.label")}>
      <LimitsSide />
      <SystemSide />
    </footer>
  )
}
