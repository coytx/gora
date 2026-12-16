import { CornerUpLeft } from "../../icons/gora"
import { cn } from "../../lib/utils"
import { useT } from "../../lib/i18n"

/** The way back from a task (its status strip, an owner question) to the project’s main chat: one icon, the name only as tooltip and label. */
export function MainChatButton({ onClick, className }: { onClick: () => void; className?: string }) {
  const t = useT()
  const label = t("macDock.tasksPanel.mainChat")
  return (
    <button type="button" onClick={onClick} title={label} aria-label={label}
      className={cn("flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground", className)}>
      <CornerUpLeft className="h-4 w-4" />
    </button>
  )
}
