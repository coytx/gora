"use client"

import { useEffect, useState } from "react"
import { ChevronDown, ChevronUp, ListChecks, X } from "../../icons/gora"
import { trpc } from "../../lib/trpc"
import { cn } from "../../lib/utils"
import { Checkbox } from "../../components/ui/checkbox"
import { IconAction } from "../../components/ui/icon-action"
import { Input } from "../../components/ui/input"
import { deleteWithUndo } from "../../components/ui/undo-toast"
import { useT } from "../../lib/i18n"
import { moveSubtask, subtaskProgress, type SubtaskItem } from "./subtask-helpers"

export type { SubtaskItem }

/** The checklist of one card in its editor. Every change is saved at once. */
export function SubtaskChecklist({ taskId }: { taskId: string }) {
  const t = useT()
  const utils = trpc.useUtils()
  const [draft, setDraft] = useState("")
  const { data = [] } = trpc.boards.subtasksList.useQuery({ taskId })
  const items = data as SubtaskItem[]
  const refresh = () => { void utils.boards.subtasksList.invalidate() }
  const add = trpc.boards.subtasksAdd.useMutation({ onSettled: refresh })
  const update = trpc.boards.subtasksUpdate.useMutation({ onSettled: refresh })
  const reorder = trpc.boards.subtasksReorder.useMutation({ onSettled: refresh })
  const remove = trpc.boards.subtasksDelete.useMutation({ onSettled: refresh })
  const restore = trpc.boards.subtasksRestore.useMutation({ onSettled: refresh })
  const progress = subtaskProgress(items)

  function submit() {
    const title = draft.trim()
    if (!title) return
    setDraft("")
    add.mutate({ taskId, title })
  }

  function move(id: string, direction: -1 | 1) {
    const ids = moveSubtask(items.map((item) => item.id), id, direction)
    if (ids) reorder.mutate({ taskId, ids })
  }

  function removeItem(item: SubtaskItem) {
    void deleteWithUndo({
      label: t("calendarBoards.boards.subtaskLabel", { title: item.title }),
      run: async () => { await remove.mutateAsync({ id: item.id }) },
      undo: async () => { await restore.mutateAsync({ id: item.id }) },
      onUndone: refresh,
    })
  }

  return (
    <div className="space-y-1.5" data-testid="subtask-checklist">
      <div className="flex items-center gap-1.5 text-body font-medium">
        <ListChecks className="size-4 text-muted-foreground" />
        {t("calendarBoards.boards.subtasks")}
        {progress && (
          <span className="ml-auto text-meta font-normal tabular-nums text-muted-foreground">
            {progress.done}/{progress.total}
          </span>
        )}
      </div>
      {items.length > 0 && (
        <ul className="space-y-0.5">
          {items.map((item, index) => (
            <SubtaskRow
              key={item.id}
              item={item}
              first={index === 0}
              last={index === items.length - 1}
              onToggle={(done) => update.mutate({ id: item.id, done })}
              onRename={(title) => update.mutate({ id: item.id, title })}
              onMove={(direction) => move(item.id, direction)}
              onDelete={() => removeItem(item)}
            />
          ))}
        </ul>
      )}
      <Input
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault()
            submit()
          }
        }}
        placeholder={t("calendarBoards.boards.subtaskAdd")}
        aria-label={t("calendarBoards.boards.subtaskAdd")}
        className="h-8 text-body"
      />
    </div>
  )
}

function SubtaskRow({ item, first, last, onToggle, onRename, onMove, onDelete }: {
  item: SubtaskItem
  first: boolean
  last: boolean
  onToggle: (done: boolean) => void
  onRename: (title: string) => void
  onMove: (direction: -1 | 1) => void
  onDelete: () => void
}) {
  const t = useT()
  const [title, setTitle] = useState(item.title)
  useEffect(() => { setTitle(item.title) }, [item.title])
  const done = Boolean(item.done)

  function commit() {
    const next = title.trim()
    if (!next) setTitle(item.title)
    else if (next !== item.title) onRename(next)
  }

  return (
    <li className="group flex items-center gap-2 rounded-sm px-1 py-0.5 hover:bg-foreground/[0.04]">
      <Checkbox
        checked={done}
        onCheckedChange={(checked) => onToggle(checked === true)}
        aria-label={done ? t("calendarBoards.boards.reopen") : t("calendarBoards.boards.markDone")}
      />
      <input
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur()
          if (event.key === "Escape") {
            setTitle(item.title)
            event.currentTarget.blur()
          }
        }}
        aria-label={t("calendarBoards.boards.subtaskRename")}
        className={cn(
          "h-6 min-w-0 flex-1 bg-transparent text-body outline-none focus-visible:rounded-sm focus-visible:ring-1 focus-visible:ring-ring",
          done && "text-muted-foreground line-through",
        )}
      />
      <span className="flex items-center opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
        <IconAction size="sm" label={t("calendarBoards.boards.subtaskMoveUp")} disabled={first} onClick={() => onMove(-1)}>
          <ChevronUp className="size-3.5" />
        </IconAction>
        <IconAction size="sm" label={t("calendarBoards.boards.subtaskMoveDown")} disabled={last} onClick={() => onMove(1)}>
          <ChevronDown className="size-3.5" />
        </IconAction>
        <IconAction size="sm" danger label={t("calendarBoards.boards.subtaskDelete")} onClick={onDelete}>
          <X className="size-3.5" />
        </IconAction>
      </span>
    </li>
  )
}
