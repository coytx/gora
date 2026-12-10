"use client"

import { memo, useEffect, useMemo, useState } from "react"
import { useAtomValue } from "jotai"
import { IconAction } from "../../components/ui/icon-action"
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover"
import { Subagents, SubagentsRunning } from "../../icons/gora"
import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { useChatViewVisible } from "../agents/context/chat-view-visibility"
import { engineLabel, elapsedMs, type BackgroundItem } from "../background-tasks/model"
import { isSubagentFailure, SubagentStatusMark } from "../background-tasks/subagent-status-mark"
import { activeSubagentCount, formatShortElapsed, subagentList } from "../background-tasks/subagent-list"
import { useBackgroundTasks } from "../background-tasks/use-background-tasks"
import { dockScopeAtom } from "../dock/dock-atoms"
import { HUB_DOCK_KEY, hubDockContext } from "../dock/dock-model"
import { useDock } from "../dock/use-dock"

/** Finished sub-agents shown in the list; the rest is in the tasks panel. */
const FINISHED_SHOWN = 6

/** Ticks once a second while the list is open and something runs, so the durations move. */
function useNow(ticking: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!ticking) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [ticking])
  return now
}

export function SubagentRow({ item, now, onOpen }: { item: BackgroundItem; now: number; onOpen: (item: BackgroundItem) => void }) {
  const elapsed = elapsedMs(item, now)
  const engine = engineLabel({ provider: item.provider, model: item.model, effort: item.effort })
  const failed = isSubagentFailure(item.status)
  // A stopped one also says why («Остановлен»); a failed one says what went wrong, in red
  const detail = item.status === "running" || item.status === "done" ? null : item.reason
  return (
    <button
      type="button"
      data-subagent-row={item.id}
      data-subagent-status={item.status}
      onClick={() => onOpen(item)}
      className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors hover:bg-foreground/[0.06] focus-visible:bg-foreground/[0.06] focus-visible:outline-none"
    >
      <SubagentStatusMark status={item.status} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-caption text-foreground">{item.title}</span>
        <span title={[engine, detail].filter(Boolean).join(" · ")} className={cn("block truncate text-meta", failed ? "text-negative" : "text-muted-foreground")}>
          {[engine, detail].filter(Boolean).join(" · ")}
        </span>
      </span>
      {elapsed !== null && <span className="shrink-0 text-meta tabular-nums text-muted-foreground">{formatShortElapsed(elapsed)}</span>}
    </button>
  )
}

/**
 * «Суб-агенты» in the Hub header, before the Telegram and trash buttons: the helpers the main agent started (managed
 * Task of any engine, the agents of a Claude Workflow), with a count of those at work. A click lists them with
 * engine, status and duration; a row opens that helper beside the main chat in the right panel.
 */
export const HubSubagentsButton = memo(function HubSubagentsButton({ chatId }: { chatId: string }) {
  const t = useT()
  const visible = useChatViewVisible()
  const scope = useAtomValue(dockScopeAtom)
  const { openPanel } = useDock({ projectKey: HUB_DOCK_KEY, ctx: hubDockContext(scope), chatId })
  const tasks = useBackgroundTasks(chatId, { enabled: visible })
  const list = useMemo(() => subagentList(tasks), [tasks])
  const [open, setOpen] = useState(false)
  const active = activeSubagentCount(list)
  const now = useNow(open && list.running.length > 0)
  const finished = list.finished.slice(0, FINISHED_SHOWN)
  const openItem = (item: BackgroundItem) => {
    setOpen(false)
    openPanel("tasks", { reveal: { kind: "task", taskId: item.id } })
  }
  const label = active > 0 ? t("hub.chat.subagents.labelRunning", { count: active }) : t("hub.chat.subagents.label")
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <IconAction label={label} badge={active} badgeClassName="-right-2 -top-1" pressed={open} data-hub-subagents="" data-running={active > 0 ? "" : undefined}>
          {active > 0 ? <SubagentsRunning /> : <Subagents />}
        </IconAction>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} className="w-80 p-1" data-hub-subagents-list="">
        {list.running.length + finished.length === 0 ? (
          <div className="px-2 py-3 text-meta text-muted-foreground">{t("hub.chat.subagents.empty")}</div>
        ) : (
          <div className="max-h-[21rem] overflow-y-auto">
            {list.running.length > 0 && (
              <>
                <div className="px-2 pb-0.5 pt-1.5 text-meta text-muted-foreground">{t("hub.chat.subagents.running")}</div>
                {list.running.map((item) => <SubagentRow key={item.id} item={item} now={now} onOpen={openItem} />)}
              </>
            )}
            {finished.length > 0 && (
              <>
                <div className="px-2 pb-0.5 pt-1.5 text-meta text-muted-foreground">{t("hub.chat.subagents.finished")}</div>
                {finished.map((item) => <SubagentRow key={item.id} item={item} now={now} onOpen={openItem} />)}
              </>
            )}
          </div>
        )}
        {list.running.length + list.finished.length > 0 && (
          <button
            type="button"
            onClick={() => { setOpen(false); openPanel("tasks") }}
            className="mt-1 w-full rounded-sm border-t border-hairline px-2 py-1.5 text-left text-meta text-muted-foreground transition-colors hover:bg-foreground/[0.06] hover:text-foreground focus-visible:outline-none"
          >
            {t("hub.chat.backgroundTasks")}
          </button>
        )}
      </PopoverContent>
    </Popover>
  )
})
