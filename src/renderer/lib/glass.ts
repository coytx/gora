import { useEffect } from "react"
import { useAtomValue } from "jotai"
import { atomWithStorage } from "jotai/utils"
import { useTheme } from "next-themes"
import { isElectronApp } from "../features/mobile-shell/viewport"
import "../styles/glass.css"

/** Preferences - «Стекло»: the dark theme's frosted «liquid glass» background. On by default. */
export const glassEnabledAtom = atomWithStorage<boolean>("preferences:glass", true, undefined, { getOnInit: true })

export type GlassSurface = "native" | "mesh"

/** What <html data-glass> / data-glass-surface say. Glass is a dark-theme look; reduced transparency always wins. */
export function resolveGlass(input: { enabled: boolean; dark: boolean; reducedTransparency: boolean; electronMac: boolean }): { on: boolean; surface: GlassSurface } {
  return { on: input.enabled && input.dark && !input.reducedTransparency, surface: input.electronMac ? "native" : "mesh" }
}

type DesktopGlassApi = { platform?: string; setGlass?: (on: boolean) => Promise<unknown> }

export function useGlassEffect(): void {
  const enabled = useAtomValue(glassEnabledAtom)
  const { resolvedTheme } = useTheme()
  const dark = resolvedTheme === "dark"
  useEffect(() => {
    const media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-transparency: reduce)") : null
    const api = (window as { desktopApi?: DesktopGlassApi }).desktopApi
    const electronMac = isElectronApp() && api?.platform === "darwin"
    const apply = () => {
      const glass = resolveGlass({ enabled, dark, reducedTransparency: !!media?.matches, electronMac })
      const root = document.documentElement
      if (glass.on) {
        root.dataset.glass = "on"
        root.dataset.glassSurface = glass.surface
      } else {
        delete root.dataset.glass
        delete root.dataset.glassSurface
      }
      if (electronMac) void api?.setGlass?.(glass.on)
    }
    apply()
    media?.addEventListener?.("change", apply)
    return () => media?.removeEventListener?.("change", apply)
  }, [enabled, dark])
}
