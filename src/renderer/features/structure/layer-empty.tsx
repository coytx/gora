"use client"

import { LayerInterface, LayerLinks } from "../../icons/gora"
import { useT } from "../../lib/i18n"

/** The empty state of the interface and links layers: what makes the layer appear, and (interface) a button to ask the agent. */
export function LayerEmpty({ layer, onAsk, asking }: { layer: "interface" | "links"; onAsk?: () => void; asking?: boolean }) {
  const t = useT()
  const Icon = layer === "interface" ? LayerInterface : LayerLinks
  return (
    <div className="flex h-full min-h-0 flex-1 items-center justify-center px-6 py-8" data-testid="structure-layer-empty" data-layer={layer}>
      <div className="flex max-w-sm flex-col items-center gap-2 text-center">
        <Icon className="h-6 w-6 text-muted-foreground" />
        <div className="text-caption font-medium text-foreground">{t(`structure.layers.empty.${layer}Title`)}</div>
        <p className="text-meta text-muted-foreground">{t(`structure.layers.empty.${layer}Hint`)}</p>
        {layer === "interface" ? (
          <button
            type="button"
            disabled={asking || !onAsk}
            onClick={onAsk}
            data-testid="structure-layer-ask"
            className="mt-2 h-8 rounded-lg bg-foreground/[0.08] px-3 text-caption font-medium text-foreground transition-colors hover:bg-foreground/[0.12] disabled:opacity-50"
          >
            {t("structure.layers.empty.askAgent")}
          </button>
        ) : null}
      </div>
    </div>
  )
}
