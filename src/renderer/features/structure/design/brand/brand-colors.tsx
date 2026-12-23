import { useState } from "react"
import { Check, Loader2, Plus, Trash2, X } from "../../../../icons/gora"
import { useT } from "../../../../lib/i18n"
import { cn } from "../../../../lib/utils"
import type { DesignBrand } from "../../../../../shared/design"
import { brandColorTokens, tokenNameOf, type BridgeBrand } from "../../../../../shared/design-canvas/brand-bridge"
import { brandPalettes, SWATCH_NAMES, type ThemeId } from "./brand-model"

export interface BrandColor { name: string; light: string; dark: string; own: boolean }

const HEX = /^#[0-9a-f]{6}$/i
const NAME = /^[a-z][a-z0-9-]{0,39}$/i

/** Every colour of the brand once: the six of the palette first, then the brand's own, each under the name it has on the canvas. */
export function brandColors(brand: Pick<DesignBrand, "tokens" | "palette" | "paletteDark">): BrandColor[] {
  const out = new Map<string, BrandColor>()
  const p = brandPalettes(brand)
  if (p) for (const name of SWATCH_NAMES) out.set(name, { name, light: p.light[name], dark: (p.dark ?? p.light)[name], own: false })
  for (const t of brand.tokens) {
    if (t.type !== "color" || !t.themes) continue
    const name = tokenNameOf(t.key)
    out.set(name, { name, light: t.themes.light, dark: t.themes.dark, own: !out.has(name) })
  }
  // what the canvas paints with: a token that holds a role wins over the palette
  const painted = brandColorTokens(brand as unknown as BridgeBrand)
  return [...out.values()].map((c) => ({ ...c, light: painted.light[c.name] ?? c.light, dark: painted.dark[c.name] ?? c.dark }))
}

/** One colour in one theme: the picker and its hex. */
function ColorInput({ label, value, onChange }: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="flex items-center gap-1.5 text-meta text-muted-foreground">
      {label}
      <span className="relative h-7 w-7 flex-shrink-0 overflow-hidden rounded-md border border-foreground/10" style={{ backgroundColor: HEX.test(value) ? value : undefined }}>
        <input type="color" aria-label={label} value={HEX.test(value) ? value.toLowerCase() : "#000000"} onChange={(e) => onChange(e.target.value)} className="absolute -inset-2 h-12 w-12 cursor-pointer opacity-0" />
      </span>
      <input value={value} spellCheck={false} maxLength={7} aria-label={`${label} hex`} onChange={(e) => onChange(e.target.value.trim())} className="h-7 w-[84px] rounded-md bg-foreground/[0.06] px-2 text-meta tabular-nums text-foreground outline-none focus:ring-1 focus:ring-ring" />
    </label>
  )
}

/**
 * The colours of the brand, changed by hand: a press on one opens it for both themes, the plus adds an own colour. What is drawn on the canvas
 * with a colour is repainted when it changes; an own colour that is in use is not taken away.
 */
export function BrandColors({ brand, theme, pending, onSave, onRemove }: {
  brand: DesignBrand
  theme: ThemeId
  pending: boolean
  /** Resolves true when the colour was written. */
  onSave: (c: { name: string; light: string; dark: string }) => Promise<boolean>
  onRemove: (name: string) => Promise<boolean>
}) {
  const t = useT()
  const [edit, setEdit] = useState<{ name: string; light: string; dark: string; isNew: boolean; own: boolean } | null>(null)
  const colors = brandColors(brand)
  const valid = !!edit && NAME.test(edit.name) && HEX.test(edit.light) && HEX.test(edit.dark) && !(edit.isNew && colors.some((c) => c.name === tokenNameOf(edit.name)))
  const labelOf = (c: BrandColor): string => (c.own ? `$${c.name}` : t(`structure.designBrand.swatch.${c.name as (typeof SWATCH_NAMES)[number]}`))
  const iconBtn = "flex h-7 w-7 flex-shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-foreground/[0.08] hover:text-foreground disabled:opacity-40"
  return (
    <section className="flex min-w-0 flex-col gap-2" data-testid="brand-colors">
      <h3 className="text-heading font-semibold text-foreground">{t("structure.designBrand.colors.title")}</h3>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(84px,1fr))] gap-2">
        {colors.map((c) => {
          const open = edit !== null && !edit.isNew && edit.name === c.name
          return (
            <button key={c.name} type="button" aria-pressed={open} title={`$${c.name} · ${c[theme]}`} onClick={() => setEdit(open ? null : { ...c, isNew: false })} className="group flex min-w-0 flex-col gap-1 text-left" data-brand-color={c.name}>
              <span className={cn("block h-12 w-full rounded-lg border transition-shadow", open ? "border-foreground/40 ring-2 ring-ring" : "border-foreground/10 group-hover:border-foreground/30")} style={{ backgroundColor: c[theme] }} />
              <span className="truncate text-meta text-foreground">{labelOf(c)}</span>
            </button>
          )
        })}
        <button type="button" title={t("structure.designBrand.colors.add")} aria-label={t("structure.designBrand.colors.add")} onClick={() => setEdit({ name: "", light: "#808080", dark: "#808080", isNew: true, own: true })} className="flex h-12 items-center justify-center rounded-lg border border-dashed border-foreground/20 text-muted-foreground hover:border-foreground/40 hover:text-foreground" data-testid="brand-color-add">
          <Plus className="h-4 w-4" />
        </button>
      </div>
      {edit ? (
        <form
          className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-lg border border-foreground/[0.12] p-2"
          data-testid="brand-color-edit"
          onSubmit={(e) => { e.preventDefault(); if (valid && !pending) void onSave({ name: edit.name, light: edit.light, dark: edit.dark }).then((ok) => { if (ok) setEdit(null) }) }}
        >
          {edit.isNew ? (
            <input autoFocus value={edit.name} spellCheck={false} maxLength={40} placeholder={t("structure.designBrand.colors.name")} aria-label={t("structure.designBrand.colors.name")} onChange={(e) => setEdit({ ...edit, name: e.target.value.trim() })} className="h-7 w-32 rounded-md bg-foreground/[0.06] px-2 text-meta text-foreground outline-none focus:ring-1 focus:ring-ring" data-testid="brand-color-name" />
          ) : <span className="text-meta font-medium text-foreground">${edit.name}</span>}
          <ColorInput label={t("structure.designBrand.theme.light")} value={edit.light} onChange={(light) => setEdit({ ...edit, light })} />
          <ColorInput label={t("structure.designBrand.theme.dark")} value={edit.dark} onChange={(dark) => setEdit({ ...edit, dark })} />
          <span className="ml-auto flex items-center gap-0.5">
            {edit.own && !edit.isNew ? <button type="button" className={iconBtn} disabled={pending} title={t("structure.designBrand.colors.remove")} aria-label={t("structure.designBrand.colors.remove")} onClick={() => void onRemove(edit.name).then((ok) => { if (ok) setEdit(null) })} data-testid="brand-color-remove"><Trash2 className="h-3.5 w-3.5" /></button> : null}
            <button type="button" className={iconBtn} title={t("structure.designBrand.colors.cancel")} aria-label={t("structure.designBrand.colors.cancel")} onClick={() => setEdit(null)}><X className="h-3.5 w-3.5" /></button>
            <button type="submit" className={cn(iconBtn, "text-foreground")} disabled={!valid || pending} title={t("structure.designBrand.colors.save")} aria-label={t("structure.designBrand.colors.save")} data-testid="brand-color-save">{pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Check className="h-3.5 w-3.5" />}</button>
          </span>
        </form>
      ) : null}
    </section>
  )
}
