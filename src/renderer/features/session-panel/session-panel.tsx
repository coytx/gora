"use client"

import { useAtomValue } from "jotai"
import { memo, useEffect, useMemo, useState, type ReactNode } from "react"
import type { SessionPanelData } from "../../../main/lib/session-panel/info"
import { buildContextBreakdown, barSegments, bytesToTokens, type ContextRowId } from "../../../shared/context-breakdown"
import { ArrowUpRight, Brain, ChevronRight, FileText, Folder, GitBranch, Globe, Info, Laptop, Layers3, Plug, Plus, Server } from "../../icons/gora"
import { IconAction } from "../../components/ui/icon-action"
import { type MCPServer, sessionInfoAtom } from "../../lib/atoms"
import { formatNumber, useT } from "../../lib/i18n"
import { useRuntimeTarget } from "../../lib/runtime-target"
import { sessionInfoFor } from "../../lib/session-info"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { formatTokens } from "../agents/ui/agent-context-indicator"
import { useFileOpen } from "../agents/mentions/render-file-mentions"
import { WidgetSection } from "../details-sidebar/widget-section"
import { CollapsibleSection } from "../dock/tabs/collapsible-section"
import { type ConnectorState, connectorsFromConfig, connectorsFromSession, remoteState, type RemoteState } from "./session-panel-model"
import { type SessionContextSnapshot, sessionContextAtomFamily } from "./session-context"

/** Bar and dot colours of the rows; the same hue in both themes, one step lighter on dark. */
const ROW_COLOR: Record<ContextRowId, string> = {
  systemPrompt: "bg-primary",
  systemTools: "bg-sky-500 dark:bg-sky-400",
  mcpTools: "bg-violet-500 dark:bg-violet-400",
  mcpInstructions: "bg-fuchsia-500 dark:bg-fuchsia-400",
  skills: "bg-emerald-500 dark:bg-emerald-400",
  memoryFiles: "bg-amber-500 dark:bg-amber-400",
  messages: "bg-foreground/60",
  autocompactBuffer: "bg-foreground/20",
  free: "bg-fill-2",
}

const STATE_DOT: Record<ConnectorState, string> = {
  connected: "bg-positive",
  needsAuth: "bg-warning",
  pending: "bg-muted-foreground/50",
  off: "bg-muted-foreground/30",
}

const REMOTE_DOT: Record<RemoteState, string> = { on: "bg-positive", connecting: "bg-warning", offline: "bg-negative", off: "bg-muted-foreground/30" }

export interface SessionPanelProps {
  /** Workspace chat id (the hub's own id in the Hub) */
  chatId: string
  /** The sub-chat whose context and session are shown */
  subChatId: string | null
  onOpenMcpSettings?: () => void
}

/**
 * «Сессия»: what the agent of this chat runs in (Среда), how full its context is (Контекст) and which MCP servers it has
 * (Коннекторы). Read-only except «Добавить» for CLAUDE.md. Environment comes from the server, the context from what the
 * engine reported to the chat view, connectors from the session's init (or the configuration before a session).
 */
export const SessionPanel = memo(function SessionPanel({ chatId, subChatId, onOpenMcpSettings }: SessionPanelProps) {
  const snapshot = useAtomValue(sessionContextAtomFamily(subChatId ?? ""))
  const sessionInfo = sessionInfoFor(useAtomValue(sessionInfoAtom), subChatId)
  const env = trpc.sessionPanel.get.useQuery({ chatId, subChatId }, { retry: false, staleTime: 15_000, refetchOnWindowFocus: false })
  const turn = snapshot?.turn ?? 0
  const refetchEnv = env.refetch
  // After each finished turn: the memory files and instructions may have changed
  useEffect(() => {
    if (turn > 0) void refetchEnv()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [turn])
  const data = env.data

  return (
    <div data-session-panel="" className="pb-2">
      <EnvSection chatId={chatId} data={data} />
      <ContextSection snapshot={snapshot} sessionInfo={sessionInfo} data={data} />
      <ConnectorsSection sessionInfo={sessionInfo} projectPath={data?.project?.path ?? null} onOpenSettings={onOpenMcpSettings} />
    </div>
  )
})

// ============================================================================
// Среда
// ============================================================================

type EnvData = SessionPanelData

function Row({ icon, label, children, align = "center" }: { icon: ReactNode; label: string; children: ReactNode; align?: "center" | "start" }) {
  return (
    <div className={cn("flex min-h-7 gap-2", align === "center" ? "items-center" : "items-start py-1")}>
      <span className="flex h-5 w-4 shrink-0 items-center text-muted-foreground [&>svg]:size-4">{icon}</span>
      <span className="w-32 shrink-0 truncate text-caption text-muted-foreground">{label}</span>
      <div className="min-w-0 flex-1 text-caption text-foreground">{children}</div>
    </div>
  )
}

function EnvSection({ chatId, data }: { chatId: string; data: EnvData | undefined }) {
  const t = useT()
  const openFile = useFileOpen()
  const utils = trpc.useUtils()
  const connection = useRuntimeTarget().target?.status
  const create = trpc.sessionPanel.createInstructions.useMutation({
    onSuccess: (result) => {
      void utils.sessionPanel.get.invalidate()
      openFile?.(result.path)
    },
  })
  if (!data) {
    return (
      <CollapsibleSection id="session-env" title={t("macDock.sessionPanel.env.title")}>
        <div className="h-7" />
      </CollapsibleSection>
    )
  }
  const remote = remoteState(data.runsOn, connection)
  const remoteLabel = { on: "remoteOn", connecting: "remoteConnecting", offline: "remoteOffline", off: "remoteOff" }[remote]
  const project = data.hub ? t("macDock.sessionPanel.env.hub") : data.project?.name ?? ""
  return (
    <CollapsibleSection id="session-env" title={t("macDock.sessionPanel.env.title")}>
      <Row icon={data.runsOn === "server" ? <Server /> : <Laptop />} label={t("macDock.sessionPanel.env.runsOn")}>
        {data.runsOn === "server" ? t("macDock.sessionPanel.env.server") : t("macDock.sessionPanel.env.local")}
      </Row>
      <Row icon={<Folder />} label={t("macDock.sessionPanel.env.project")} align="start">
        <div className="truncate">{project}</div>
        <div className="truncate text-meta text-muted-foreground" title={data.folder ?? undefined}>
          {data.folder ?? t("macDock.sessionPanel.env.noFolder")}
        </div>
      </Row>
      {data.branch && (
        <Row icon={<GitBranch />} label={t("macDock.sessionPanel.env.branch")}>
          <span className="block truncate">{data.branch}</span>
        </Row>
      )}
      <Row icon={<FileText />} label={t("macDock.sessionPanel.env.instructions")} align="start">
        {data.instructions.length > 0 ? (
          <ul className="space-y-0.5">
            {data.instructions.map((file) => (
              <li key={file.path} className="flex min-h-5 items-center gap-1">
                <button
                  type="button"
                  onClick={() => openFile?.(file.path)}
                  disabled={!openFile}
                  title={file.path}
                  className="min-w-0 truncate rounded-sm text-left enabled:hover:underline"
                >
                  {file.name}
                </button>
                {file.scope === "user" && <span className="shrink-0 text-meta text-muted-foreground">{t("macDock.sessionPanel.env.userFile")}</span>}
                <span className="ml-auto shrink-0 text-meta tabular-nums text-muted-foreground">{formatTokens(bytesToTokens(file.bytes))}</span>
              </li>
            ))}
          </ul>
        ) : (
          <span className="text-muted-foreground">{t("macDock.sessionPanel.env.instructionsNone")}</span>
        )}
        {data.addPath && data.instructions.every((file) => file.scope !== "project") && (
          <button
            type="button"
            onClick={() => create.mutate({ chatId })}
            disabled={create.isPending}
            title={t("macDock.sessionPanel.env.addTitle")}
            className="mt-0.5 inline-flex h-5 items-center gap-1 rounded-sm text-meta text-primary enabled:hover:underline"
          >
            <Plus className="size-3" />
            {t("macDock.sessionPanel.env.add")}
          </button>
        )}
      </Row>
      <Row icon={<Brain />} label={t("macDock.sessionPanel.env.memory")}>
        {data.memory.length > 0 ? (
          <span>{t("macDock.sessionPanel.env.memoryCount", { count: data.memory.length })}</span>
        ) : (
          <span className="text-muted-foreground">{t("macDock.sessionPanel.env.memoryNone")}</span>
        )}
      </Row>
      <Row icon={<Globe />} label={t("macDock.sessionPanel.env.remote")}>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className={cn("size-1.5 rounded-full", REMOTE_DOT[remote])} />
          {t(`macDock.sessionPanel.env.${remoteLabel}`)}
        </span>
      </Row>
    </CollapsibleSection>
  )
}

// ============================================================================
// Контекст
// ============================================================================

function ContextSection({
  snapshot,
  sessionInfo,
  data,
}: {
  snapshot: SessionContextSnapshot | null
  sessionInfo: ReturnType<typeof sessionInfoFor>
  data: EnvData | undefined
}) {
  const t = useT()
  const [open, setOpen] = useState<"mcpTools" | "skills" | "memoryFiles" | null>(null)
  const breakdown = useMemo(
    () =>
      snapshot
        ? buildContextBreakdown({
            provider: snapshot.provider,
            used: snapshot.used,
            window: snapshot.window,
            tools: sessionInfo?.tools,
            skills: sessionInfo?.skills,
            memoryFiles: [...(data?.instructions ?? []), ...(data?.memory ?? []).filter((file) => file.name.endsWith("MEMORY.md"))].map((file) => ({ name: file.name, bytes: file.bytes })),
            report: snapshot.report,
          })
        : null,
    [snapshot, sessionInfo, data],
  )

  if (!snapshot || !breakdown || breakdown.used === 0) {
    return (
      <CollapsibleSection id="session-context" title={t("macDock.sessionPanel.context.title")}>
        <div className="flex h-7 items-center gap-2 text-caption text-muted-foreground">
          <Layers3 className="size-4" />
          {t("macDock.sessionPanel.context.empty")}
        </div>
      </CollapsibleSection>
    )
  }

  const approx = snapshot.estimated ? "≈" : ""
  const used = `${approx}${formatTokens(breakdown.used)}`
  const headline = breakdown.window ? t("macDock.sessionPanel.context.usedOf", { used, window: formatTokens(breakdown.window) }) : t("macDock.sessionPanel.context.usedOnly", { used })
  // An engine that reports only the total draws it as one segment
  const segments = breakdown.source === "total" ? [{ id: "messages" as const, tokens: breakdown.used }] : barSegments(breakdown)
  const estimatedRows = breakdown.source === "estimated"
  const lists = {
    mcpTools: breakdown.mcpTools.map((tool) => ({ key: `${tool.serverName ?? ""}/${tool.name}`, name: tool.name, hint: tool.serverName, tokens: tool.tokens })),
    skills: breakdown.skillList.map((skill) => ({ key: skill.name, name: skill.name, hint: undefined, tokens: skill.tokens })),
    memoryFiles: breakdown.memoryList.map((file) => ({ key: file.name, name: file.name.split("/").slice(-2).join("/"), hint: undefined, tokens: file.tokens })),
  }
  const counts = {
    mcpTools: t("macDock.sessionPanel.context.toolsCount", { count: breakdown.mcpToolCount }),
    skills: t("macDock.sessionPanel.context.skillsCount", { count: breakdown.skillCount }),
    memoryFiles: t("macDock.sessionPanel.context.filesCount", { count: breakdown.memoryFileCount }),
  }

  return (
    <CollapsibleSection
      id="session-context"
      title={t("macDock.sessionPanel.context.title")}
      meta={breakdown.percent !== null ? t("macDock.sessionPanel.context.percent", { percent: formatNumber(Math.round(breakdown.percent)) }) : undefined}
    >
      <div className="text-caption tabular-nums text-foreground">{headline}</div>
      {breakdown.window ? (
        <div
          role="img"
          aria-label={headline}
          className="mt-1.5 flex h-1.5 w-full overflow-hidden rounded-full bg-fill-2"
        >
          {segments.map((row) => (
            <span
              key={row.id}
              data-segment={row.id}
              className={cn("h-full", ROW_COLOR[row.id], row.id === "autocompactBuffer" && "opacity-70")}
              style={{ width: `${Math.min(100, (row.tokens / breakdown.window!) * 100)}%` }}
            />
          ))}
        </div>
      ) : (
        <div className="mt-1 text-meta text-muted-foreground">{t("macDock.sessionPanel.context.windowUnknown")}</div>
      )}

      {breakdown.source === "total" ? (
        <div className="mt-2 flex items-center gap-1.5 text-meta text-muted-foreground">
          <Info className="size-3.5 shrink-0" />
          {t("macDock.sessionPanel.context.engineTotal")}
        </div>
      ) : (
        <ul className="mt-2" data-context-rows={breakdown.source}>
          {breakdown.rows.map((row) => {
            const expandable = row.id === "mcpTools" || row.id === "skills" || row.id === "memoryFiles" ? row.id : null
            const items = expandable ? lists[expandable] : []
            const expanded = expandable !== null && open === expandable
            // A row that holds nothing (no MCP tools, no skills) is left out; messages and free space always show
            const hidden = row.tokens === 0 && row.id !== "messages" && row.id !== "free"
            if (hidden) return null
            return (
              <li key={row.id}>
                <div className="flex h-6 items-center gap-2 text-caption">
                  <span aria-hidden className={cn("size-2 shrink-0 rounded-[3px]", ROW_COLOR[row.id])} />
                  <span className="min-w-0 truncate text-ink-secondary">{t(`macDock.sessionPanel.context.rows.${row.id}`)}</span>
                  {expandable && (
                    <button
                      type="button"
                      aria-expanded={expanded}
                      aria-label={t(expanded ? "macDock.sessionPanel.context.collapse" : "macDock.sessionPanel.context.expand")}
                      onClick={() => setOpen(expanded ? null : expandable)}
                      className="flex h-5 items-center gap-0.5 rounded-sm px-1 text-meta text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {counts[expandable]}
                      <ChevronRight className={cn("size-3.5 transition-transform", expanded && "rotate-90")} />
                    </button>
                  )}
                  <span className="ml-auto shrink-0 tabular-nums text-muted-foreground">
                    {estimatedRows && row.id !== "free" ? "≈" : ""}
                    {formatTokens(row.tokens)}
                  </span>
                </div>
                {expanded && (
                  <ul className="mb-1 ml-4 max-h-40 overflow-y-auto border-l border-hairline pl-2">
                    {items.map((item) => (
                      <li key={item.key} className="flex h-5 items-center gap-2 text-meta text-muted-foreground">
                        <span className="min-w-0 truncate" title={item.name}>{item.name}</span>
                        {item.hint && <span className="shrink-0 opacity-70">{item.hint}</span>}
                        {item.tokens !== undefined && <span className="ml-auto shrink-0 tabular-nums">{formatTokens(item.tokens)}</span>}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            )
          })}
        </ul>
      )}
      {estimatedRows && (
        <div className="mt-1.5 flex items-start gap-1.5 text-meta text-muted-foreground">
          <Info className="mt-px size-3.5 shrink-0" />
          <span>{t("macDock.sessionPanel.context.estimated")}</span>
        </div>
      )}
    </CollapsibleSection>
  )
}

// ============================================================================
// Коннекторы
// ============================================================================

function ConnectorsSection({ sessionInfo, projectPath, onOpenSettings }: { sessionInfo: ReturnType<typeof sessionInfoFor>; projectPath: string | null; onOpenSettings?: () => void }) {
  const t = useT()
  // Before the first turn there is no session: the configured servers stand in (the settings page reads the same query)
  const config = trpc.claude.getAllMcpConfig.useQuery(undefined, { enabled: !sessionInfo, staleTime: 60_000, refetchOnWindowFocus: false, retry: false })
  const rows = useMemo(
    () =>
      sessionInfo
        ? connectorsFromSession(sessionInfo.mcpServers as MCPServer[], sessionInfo.tools)
        : connectorsFromConfig((config.data as { groups?: Parameters<typeof connectorsFromConfig>[0] } | undefined)?.groups, projectPath),
    [sessionInfo, config.data, projectPath],
  )
  const problems = rows.filter((row) => row.state === "needsAuth" || row.state === "off").length
  return (
    <CollapsibleSection
      id="session-connectors"
      title={t("macDock.sessionPanel.connectors.title")}
      meta={rows.length > 0 ? `${rows.length - problems}/${rows.length}` : undefined}
    >
      {rows.length === 0 ? (
        <div className="flex h-7 items-center gap-2 text-caption text-muted-foreground">
          <Plug className="size-4" />
          {sessionInfo || config.isFetched ? t("macDock.sessionPanel.connectors.none") : t("macDock.sessionPanel.connectors.notStarted")}
        </div>
      ) : (
        <ul>
          {rows.map((row) => (
            <li key={row.name} className="flex h-7 items-center gap-2 text-caption">
              <Plug className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate text-foreground" title={row.name}>{row.name}</span>
              {row.tools ? <span className="shrink-0 text-meta tabular-nums text-muted-foreground">{t("macDock.sessionPanel.connectors.tools", { count: row.tools })}</span> : null}
              <span className="ml-auto flex shrink-0 items-center gap-1.5 text-meta text-muted-foreground">
                <span aria-hidden className={cn("size-1.5 rounded-full", STATE_DOT[row.state])} />
                {t(`macDock.sessionPanel.connectors.${row.state}`)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {onOpenSettings && (
        <div className="mt-1">
          <IconAction label={t("macDock.sessionPanel.connectors.settings")} size="sm" onClick={onOpenSettings}>
            <ArrowUpRight />
          </IconAction>
        </div>
      )}
    </CollapsibleSection>
  )
}
