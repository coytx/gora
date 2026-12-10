"use client"

import { useEffect, useRef, useState } from "react"
import { Check, ChevronDown, Pencil, Plus } from "../../icons/gora"
import { cn } from "../../lib/utils"
import type { ReactNode } from "react"
import { useT } from "../../lib/i18n"

export type HubModeItem = {
  id: string
  name: string
  systemPrompt: string
}

/**
 * Personality switcher for Hub chat: the personality's name as the title of
 * the conversation (no frame, the first letter on the feed's text line) with a
 * dropdown to switch, create and edit.
 */
export function HubModeSwitcher({
  modes,
  activeModeId,
  onSelect,
  onCreate,
  onEdit,
  loading,
  mark,
}: {
  modes: HubModeItem[]
  activeModeId: string | null
  onSelect: (modeId: string) => void
  onCreate: () => void
  onEdit: (mode: HubModeItem) => void
  loading?: boolean
  /** The base persona's mark in front of the name (the animated snake); the caller owns its state */
  mark?: ReactNode
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // modes[0] («Основной») only when no id is known: an id missing from the list is not shown as the default.
  const active = activeModeId ? modes.find((m) => m.id === activeModeId) ?? null : modes[0] ?? null

  useEffect(() => {
    if (!open) return
    const onDoc = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    document.addEventListener("mousedown", onDoc)
    document.addEventListener("keydown", onKey)
    return () => {
      document.removeEventListener("mousedown", onDoc)
      document.removeEventListener("keydown", onKey)
    }
  }, [open])

  return (
    <div ref={ref} className="relative -ml-2 min-w-0">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={loading}
        className="inline-flex h-8 max-w-[min(100%,280px)] items-center gap-1 rounded-md px-2 text-lead font-medium text-foreground transition-colors hover:bg-muted"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {(!active || active.id === "hub-default") && mark}
        <span className="truncate">
          {active?.name ?? (loading ? t("common.loading") : t("hub.modeSwitcher.persona"))}
        </span>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-180",
          )}
        />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute left-0 top-full z-50 mt-1 max-h-[60vh] min-w-[260px] max-w-[340px] overflow-hidden rounded-lg border border-hairline-strong bg-card shadow-float"
        >
          <div className="border-b border-hairline px-3 py-2">
            <div className="text-meta font-medium text-foreground">{t("hub.modeSwitcher.title")}</div>
            <div className="text-meta text-muted-foreground">
              {t("hub.modeSwitcher.subtitle")}
            </div>
          </div>
          <div className="max-h-[40vh] overflow-y-auto py-1">
            {modes.length === 0 ? (
              <div className="px-3 py-3 text-meta text-muted-foreground">
                {t("hub.modeSwitcher.empty")}
              </div>
            ) : (
              modes.map((mode) => {
                const isActive = mode.id === active?.id
                const isBuiltinDefault = mode.id === "hub-default"
                const hint = isBuiltinDefault
                  ? t("hub.modeSwitcher.baseHint")
                  : mode.systemPrompt.trim().split("\n")[0]?.slice(0, 80) ||
                    t("hub.modeSwitcher.defaultPrompt")
                return (
                  <div
                    key={mode.id}
                    className={cn(
                      "group flex items-start gap-1 px-1",
                      isActive && "bg-muted/60",
                    )}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        onSelect(mode.id)
                        setOpen(false)
                      }}
                      className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-2 py-2 text-left hover:bg-muted"
                    >
                      <Check
                        className={cn(
                          "mt-0.5 h-4 w-4 shrink-0",
                          isActive ? "opacity-100" : "opacity-0",
                        )}
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-body font-medium text-foreground">
                          {mode.name}
                        </span>
                        <span className="block truncate text-meta text-muted-foreground">
                          {hint}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={t("hub.modeSwitcher.edit", { name: mode.name })}
                      onClick={() => {
                        setOpen(false)
                        onEdit(mode)
                      }}
                      className="mt-1 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      <Pencil className="h-4 w-4" />
                    </button>
                  </div>
                )
              })
            )}
          </div>
          <div className="border-t border-hairline p-1">
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false)
                onCreate()
              }}
              className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-body font-medium text-foreground hover:bg-muted"
            >
              <Plus className="h-4 w-4" />
              {t("hub.modeSwitcher.new")}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
