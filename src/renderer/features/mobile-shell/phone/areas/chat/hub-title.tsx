import { useState } from "react"
import { useAtomValue } from "jotai"
import { toast } from "sonner"
import { useT } from "../../../../../lib/i18n"
import { trpc } from "../../../../../lib/trpc"
import { ChevronDown, MoreHorizontal, Plus, X } from "../../../../../icons/gora"
import { HubSnake } from "../../../../dashboard/hub-snake"
import { PhoneSheet, PhoneSheetRow } from "../../phone-sheet"
import { phoneNav } from "../../phone-nav"
import { clearChatHistory } from "../../../../agents/lib/chat-history-client"
import { subChatStatusAtomFamily } from "../../../../agents/stores/sub-chat-status"

export interface PhoneHubMode { id: string; name: string; systemPrompt: string }

/**
 * The phone's title row of the Gora hub chat (mockup 03): ✕ (closes the chat step of the nav stack), the Gora mark, «Gora» over the
 * active personality (a tap opens the personalities as a sheet) and «…» (clear the chat, tasks, Telegram mirror).
 */
export function PhoneHubTitle({ modes, activeModeId, loading, onSelect, onCreate, onEdit, chatId, subChatId }: {
  modes: PhoneHubMode[]
  activeModeId: string | null
  loading?: boolean
  onSelect: (id: string) => void
  onCreate: () => void
  onEdit: (mode: PhoneHubMode) => void
  chatId: string
  subChatId: string | null
}) {
  const t = useT()
  const [sheet, setSheet] = useState<"modes" | "menu" | null>(null)
  const active = activeModeId ? modes.find((m) => m.id === activeModeId) ?? null : modes[0] ?? null
  return (
    <div className="gora-hubtitle" data-phone-hub-title="">
      <button type="button" className="gora-hubtitle-btn" aria-label={t("phoneChat.title.close")} onClick={() => phoneNav.close()}><X size={22} /></button>
      <span className="gora-hubtitle-logo" aria-hidden="true"><HubSnake chatId={chatId} /></span>
      <button type="button" className="gora-hubtitle-main" disabled={loading} aria-haspopup="dialog" aria-label={t("phoneChat.title.persona")} onClick={() => setSheet("modes")}>
        <span className="gora-hubtitle-name">{t("phoneShell.hubChat")}</span>
        <span className="gora-hubtitle-sub"><span>{active?.name ?? (loading ? t("common.loading") : t("hub.modeSwitcher.persona"))}</span><ChevronDown size={14} /></span>
      </button>
      <button type="button" className="gora-hubtitle-btn" aria-label={t("phoneChat.title.more")} aria-haspopup="dialog" onClick={() => setSheet("menu")}><MoreHorizontal size={22} /></button>
      {sheet === "modes" && (
        <PhoneSheet open onOpenChange={(o) => { if (!o) setSheet(null) }} title={t("hub.modeSwitcher.title")}>
          {modes.map((m) => (
            <PhoneSheetRow key={m.id} selected={m.id === active?.id} onClick={() => { onSelect(m.id); setSheet(null) }} trailing={<span className={m.id === active?.id ? "gora-radio gora-radio-on" : "gora-radio"} aria-hidden="true" />}>{m.name}</PhoneSheetRow>
          ))}
          {active && <PhoneSheetRow onClick={() => { onEdit(active); setSheet(null) }}>{t("hub.modeSwitcher.edit", { name: active.name })}</PhoneSheetRow>}
          <PhoneSheetRow icon={<Plus size={20} />} onClick={() => { onCreate(); setSheet(null) }}>{t("hub.modeSwitcher.new")}</PhoneSheetRow>
        </PhoneSheet>
      )}
      {sheet === "menu" && <HubMenuSheet chatId={chatId} subChatId={subChatId} onClose={() => setSheet(null)} />}
    </div>
  )
}

function HubMenuSheet({ chatId, subChatId, onClose }: { chatId: string; subChatId: string | null; onClose: () => void }) {
  const t = useT()
  const status = useAtomValue(subChatStatusAtomFamily(subChatId ?? ""))
  const running = status === "streaming" || status === "submitted"
  const utils = trpc.useUtils()
  const mirror = trpc.telegram.mirror.useQuery({ chatId }, { staleTime: 15_000 })
  const setMirror = trpc.telegram.setMirror.useMutation({
    onSuccess: () => void utils.telegram.mirror.invalidate({ chatId }),
    onError: () => toast.error(t("chat.header.tgMirrorFailed")),
  })
  const go = (mode: "restart" | "delete") => { onClose(); if (subChatId) void clearChatHistory(subChatId, mode) }
  return (
    <PhoneSheet open onOpenChange={(o) => { if (!o) onClose() }} title={t("phoneChat.title.more")}>
      {mirror.data?.available && (
        <PhoneSheetRow disabled={setMirror.isPending} selected={mirror.data.enabled} onClick={() => setMirror.mutate({ chatId, enabled: !mirror.data?.enabled })}>
          {mirror.data.enabled ? t("chat.header.tgMirrorOn") : t("chat.header.tgMirror")}
        </PhoneSheetRow>
      )}
      <PhoneSheetRow disabled={running || !subChatId} onClick={() => go("restart")}>{t("chat.history.clearRestart")}</PhoneSheetRow>
      <PhoneSheetRow danger disabled={running || !subChatId} onClick={() => go("delete")}>{t("chat.history.clearDelete")}</PhoneSheetRow>
    </PhoneSheet>
  )
}
