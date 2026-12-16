import { isProfileFenced, useRuntimeTarget } from "../../../lib/runtime-target"
import { useTheme } from "next-themes"
import { useState, useEffect, useCallback, useMemo } from "react"
import { IconSpinner } from "../../../icons"
import { useAtom, useSetAtom } from "jotai"
import { motion, AnimatePresence } from "motion/react"
import { localePreferenceAtom, useT, type LocalePreference } from "../../../lib/i18n"
import { LOCALES, LOCALE_META } from "../../../../shared/i18n"
import { appStore } from "../../../lib/jotai-store"
import { cn } from "../../../lib/utils"
import {
  selectedFullThemeIdAtom,
  fullThemeDataAtom,
  systemLightThemeIdAtom,
  systemDarkThemeIdAtom,
  importedThemesAtom,
  type VSCodeFullTheme,
  chatBackdropAtom,
  chatBackdropIntensityAtom,
  sidebarIconsAtom,
  statusBarEnabledAtom,
} from "../../../lib/atoms"
import {
  BUILTIN_THEMES,
  getBuiltinThemeById,
  BUILTIN_THEME_NAMES,
} from "../../../lib/themes/builtin-themes"
import {
  generateCSSVariables,
  applyCSSVariables,
  removeCSSVariables,
  getThemeTypeFromColors,
} from "../../../lib/themes/vscode-to-css-mapping"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectSeparator,
  SelectLabel,
  SelectGroup,
} from "../../../components/ui/select"
import { Switch } from "../../../components/ui/switch"
import { glassEnabledAtom } from "../../../lib/glass"

const BACKDROP_CHOICES = ["binary-quiet", "binary", "binary-bright", "relief", "dots", "none"] as const
type BackdropChoice = (typeof BACKDROP_CHOICES)[number]

// Hook to detect narrow screen
function useIsNarrowScreen(): boolean {
  const [isNarrow, setIsNarrow] = useState(false)

  useEffect(() => {
    const checkWidth = () => {
      setIsNarrow(window.innerWidth <= 768)
    }

    checkWidth()
    window.addEventListener("resize", checkWidth)
    return () => window.removeEventListener("resize", checkWidth)
  }, [])

  return isNarrow
}

// Check if a hex color is visible (not too transparent)
function isVisibleColor(hex: string | undefined): boolean {
  if (!hex) return false
  // Remove # if present
  const cleanHex = hex.replace(/^#/, "")
  // If 8 characters, check alpha
  if (cleanHex.length === 8) {
    const alpha = parseInt(cleanHex.slice(6, 8), 16)
    // Consider colors with less than 50% opacity as "not visible" for accent purposes
    return alpha >= 128
  }
  return true
}

// Theme preview box with dot and "Aa" text
function ThemePreviewBox({
  theme,
  size = "md",
  className,
}: {
  theme: VSCodeFullTheme | null
  size?: "sm" | "md"
  className?: string
}) {
  const bgColor = theme?.colors?.["editor.background"] || "#1a1a1a"
  
  // Get accent color, preferring button.background and skipping transparent colors
  const getAccentColor = () => {
    const candidates = [
      theme?.colors?.["button.background"],
      theme?.colors?.["textLink.foreground"],
      theme?.colors?.["focusBorder"],
      theme?.colors?.["activityBarBadge.background"],
    ]
    for (const color of candidates) {
      if (isVisibleColor(color)) {
        return color
      }
    }
    return "#0034FF"
  }
  
  const accentColor = getAccentColor()
  const isDark = theme ? theme.type === "dark" : true

  const sizeClasses =
    size === "sm"
      ? "w-7 h-5 text-meta gap-1 rounded-sm"
      : "w-8 h-6 text-meta gap-1 rounded-sm"

  const dotSize = size === "sm" ? "w-1 h-1" : "w-2 h-2"

  return (
    <div
      className={cn(
        "flex-shrink-0 flex items-center justify-center font-semibold",
        sizeClasses,
        className,
      )}
      style={{
        backgroundColor: bgColor,
        boxShadow: "inset 0 0 0 0.5px rgba(128, 128, 128, 0.3)",
      }}
    >
      {/* Accent dot to the left of text */}
      <div
        className={cn("rounded-full flex-shrink-0", dotSize)}
        style={{ backgroundColor: accentColor }}
      />
      <span style={{ color: isDark ? "#fff" : "#000", opacity: 0.9 }}>Aa</span>
    </div>
  )
}

export function AgentsAppearanceTab({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT()
  const [localePreference, setLocalePreference] = useAtom(localePreferenceAtom, { store: appStore })
  const forcedLanguage = typeof window !== "undefined" ? window.desktopApi?.uiLang : undefined
  const { resolvedTheme, setTheme: setNextTheme } = useTheme()
  const { target } = useRuntimeTarget()
  const canDiscoverEditorThemes = target?.kind === "local" && !isProfileFenced(target)
  const [mounted, setMounted] = useState(false)
  const isNarrowScreen = useIsNarrowScreen()

  const [sidebarIcons, setSidebarIcons] = useAtom(sidebarIconsAtom)
  const [statusBar, setStatusBar] = useAtom(statusBarEnabledAtom)
  const [glass, setGlass] = useAtom(glassEnabledAtom)
  const [chatBackdrop, setChatBackdrop] = useAtom(chatBackdropAtom)
  const [chatBackdropIntensity, setChatBackdropIntensity] = useAtom(chatBackdropIntensityAtom)
  const backdropChoice: BackdropChoice = chatBackdrop === "binary" ? (chatBackdropIntensity === "quiet" ? "binary-quiet" : chatBackdropIntensity === "bright" ? "binary-bright" : "binary") : chatBackdrop
  const handleBackdropChoice = (choice: string) => {
    if (choice.startsWith("binary")) {
      setChatBackdrop("binary")
      setChatBackdropIntensity(choice === "binary-quiet" ? "quiet" : choice === "binary-bright" ? "bright" : "normal")
    } else setChatBackdrop(choice as "relief" | "dots" | "none")
  }
  // Theme atoms
  const [selectedThemeId, setSelectedThemeId] = useAtom(selectedFullThemeIdAtom)
  const [systemLightThemeId, setSystemLightThemeId] = useAtom(
    systemLightThemeIdAtom,
  )
  const [systemDarkThemeId, setSystemDarkThemeId] = useAtom(
    systemDarkThemeIdAtom,
  )
  const setFullThemeData = useSetAtom(fullThemeDataAtom)
  const [importedThemes, setImportedThemes] = useAtom(importedThemesAtom)

  // VS Code themes state
  const [isScanning, setIsScanning] = useState(false)

  useEffect(() => {
    setMounted(true)
  }, [])

  // Scan and load VS Code themes on mount
  useEffect(() => {
    if (!mounted || !canDiscoverEditorThemes) return
    const api = window.desktopApi
    if (typeof api?.scanVSCodeThemes !== "function") return
    if (typeof api?.loadVSCodeTheme !== "function") return

    const loadAllThemes = async () => {
      setIsScanning(true)
      try {
        const discovered = await api.scanVSCodeThemes()
        // Filter out themes that are already builtin
        const newThemes = discovered.filter(
          (t) => !BUILTIN_THEME_NAMES.has(t.name.toLowerCase())
        )

        // Load all themes in parallel
        const loadedThemes = await Promise.all(
          newThemes.map(async (theme) => {
            try {
              const fullTheme = await api.loadVSCodeTheme(theme.path)
              return {
                ...fullTheme,
                id: theme.id,
                source: "imported" as const,
              } as VSCodeFullTheme
            } catch (err) {
              console.error("[appearance-tab] Failed to load theme:", theme.name, err)
              return null
            }
          })
        )

        // Filter out failed loads and update imported themes
        const validThemes = loadedThemes.filter((t): t is VSCodeFullTheme => t !== null)
        setImportedThemes(validThemes)
      } catch (error) {
        console.error("Failed to load VS Code themes:", error)
      } finally {
        setIsScanning(false)
      }
    }

    loadAllThemes()
  }, [mounted, canDiscoverEditorThemes, setImportedThemes])

  // Group themes by type
  const darkThemes = useMemo(
    () => BUILTIN_THEMES.filter((t) => t.type === "dark"),
    [],
  )
  const lightThemes = useMemo(
    () => BUILTIN_THEMES.filter((t) => t.type === "light"),
    [],
  )

  // Is system mode selected
  const isSystemMode = selectedThemeId === null

  // Get the current theme for display
  const currentTheme = useMemo(() => {
    if (selectedThemeId === null) {
      return null // System mode
    }
    // Check in both builtin and imported themes
    return BUILTIN_THEMES.find((t) => t.id === selectedThemeId) ||
           importedThemes.find((t) => t.id === selectedThemeId) ||
           null
  }, [selectedThemeId, importedThemes])

  // Get theme objects for system mode selectors
  const systemLightTheme = useMemo(
    () => getBuiltinThemeById(systemLightThemeId),
    [systemLightThemeId],
  )
  const systemDarkTheme = useMemo(
    () => getBuiltinThemeById(systemDarkThemeId),
    [systemDarkThemeId],
  )

  // Apply theme based on current settings
  const applyTheme = useCallback(
    (themeId: string | null) => {
      if (themeId === null) {
        // System mode - apply theme based on system preference
        removeCSSVariables()
        setFullThemeData(null)
        setNextTheme("system")

        // Apply the appropriate system theme
        const isDark = resolvedTheme === "dark"
        const systemTheme = isDark
          ? getBuiltinThemeById(systemDarkThemeId)
          : getBuiltinThemeById(systemLightThemeId)

        if (systemTheme) {
          const cssVars = generateCSSVariables(systemTheme.colors)
          applyCSSVariables(cssVars)
        }
        return
      }

      // Check in both builtin and imported themes
      const theme = BUILTIN_THEMES.find((t) => t.id === themeId) ||
                    importedThemes.find((t) => t.id === themeId)
      if (theme) {
        setFullThemeData(theme)

        // Apply CSS variables
        const cssVars = generateCSSVariables(theme.colors)
        applyCSSVariables(cssVars)

        // Sync next-themes with theme type
        const themeType = getThemeTypeFromColors(theme.colors)
        if (themeType === "dark") {
          document.documentElement.classList.add("dark")
          document.documentElement.classList.remove("light")
        } else {
          document.documentElement.classList.remove("dark")
          document.documentElement.classList.add("light")
        }
        setNextTheme(themeType)
      }
    },
    [
      resolvedTheme,
      systemLightThemeId,
      systemDarkThemeId,
      setFullThemeData,
      setNextTheme,
      importedThemes,
    ],
  )

  // Handle main theme selection
  const handleThemeChange = useCallback(
    (value: string) => {
      if (value === "system") {
        setSelectedThemeId(null)
        applyTheme(null)
      } else {
        setSelectedThemeId(value)
        applyTheme(value)
      }
    },
    [setSelectedThemeId, applyTheme],
  )

  // Handle system light theme change
  const handleSystemLightThemeChange = useCallback(
    (themeId: string) => {
      setSystemLightThemeId(themeId)
      // If currently in light mode, apply the new theme
      if (resolvedTheme === "light" && selectedThemeId === null) {
        const theme = getBuiltinThemeById(themeId)
        if (theme) {
          const cssVars = generateCSSVariables(theme.colors)
          applyCSSVariables(cssVars)
        }
      }
    },
    [setSystemLightThemeId, resolvedTheme, selectedThemeId],
  )

  // Handle system dark theme change
  const handleSystemDarkThemeChange = useCallback(
    (themeId: string) => {
      setSystemDarkThemeId(themeId)
      // If currently in dark mode, apply the new theme
      if (resolvedTheme === "dark" && selectedThemeId === null) {
        const theme = getBuiltinThemeById(themeId)
        if (theme) {
          const cssVars = generateCSSVariables(theme.colors)
          applyCSSVariables(cssVars)
        }
      }
    },
    [setSystemDarkThemeId, resolvedTheme, selectedThemeId],
  )

  // Group imported themes by type
  const importedDarkThemes = useMemo(
    () => importedThemes.filter((t) => t.type === "dark"),
    [importedThemes],
  )
  const importedLightThemes = useMemo(
    () => importedThemes.filter((t) => t.type === "light"),
    [importedThemes],
  )

  // Re-apply theme when system preference changes
  useEffect(() => {
    if (selectedThemeId === null && mounted) {
      const isDark = resolvedTheme === "dark"
      const systemTheme = isDark
        ? getBuiltinThemeById(systemDarkThemeId)
        : getBuiltinThemeById(systemLightThemeId)

      if (systemTheme) {
        const cssVars = generateCSSVariables(systemTheme.colors)
        applyCSSVariables(cssVars)
      }
    }
  }, [
    resolvedTheme,
    selectedThemeId,
    systemLightThemeId,
    systemDarkThemeId,
    mounted,
  ])

  if (!mounted) {
    return (
      <div className={embedded ? "settings-form space-y-6" : "settings-form mx-auto w-full max-w-[848px] p-6 space-y-6"}>
        <div className="h-48 flex items-center justify-center">
          <IconSpinner className="h-8 w-8 text-foreground" />
        </div>
      </div>
    )
  }

  return (
    <div className={embedded ? "settings-form space-y-6" : "settings-form mx-auto w-full max-w-[848px] p-6 space-y-6"}>
      {/* Header - hidden on narrow screens since it's in the navigation bar */}
      {!embedded && !isNarrowScreen && (
        <div className="flex flex-col space-y-2 text-center sm:text-left">
          <h3 className="text-caption font-semibold text-foreground">{t("settingsGeneral.appearanceTab.title")}</h3>
          <p className="text-meta text-muted-foreground">
            {t("settingsGeneral.appearanceTab.subtitle")}
          </p>
        </div>
      )}

      {/* Interface Theme Section */}
      <div className="settings-form-section divide-y divide-border">
        {/* Main theme selector */}
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">
              {t("settingsGeneral.appearanceTab.interfaceTheme")}
            </span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.appearanceTab.interfaceThemeHint")}
            </span>
          </div>

          <Select
            value={selectedThemeId ?? "system"}
            onValueChange={handleThemeChange}
          >
            <SelectTrigger className="w-auto px-2">
              <div className="flex items-center gap-2 min-w-0 -ml-1">
                {isSystemMode ? (
                  <>
                    <ThemePreviewBox
                      theme={
                        resolvedTheme === "dark"
                          ? (systemDarkTheme ?? null)
                          : (systemLightTheme ?? null)
                      }
                    />
                    <span className="text-meta truncate">{t("settingsGeneral.appearanceTab.system")}</span>
                  </>
                ) : (
                  <>
                    <ThemePreviewBox theme={currentTheme} />
                    <span className="text-meta truncate">
                      {currentTheme?.name || t("settingsGeneral.appearanceTab.choose")}
                    </span>
                  </>
                )}
              </div>
            </SelectTrigger>
            <SelectContent className="max-h-[300px]">
              {/* System option */}
              <SelectItem value="system">
                <div className="flex items-center gap-2">
                  <ThemePreviewBox
                    theme={
                      resolvedTheme === "dark"
                        ? (systemDarkTheme ?? null)
                        : (systemLightTheme ?? null)
                    }
                    size="sm"
                  />
                  <span className="truncate">{t("settingsGeneral.appearanceTab.system")}</span>
                </div>
              </SelectItem>

              {/* Light themes */}
              {lightThemes.map((theme) => (
                <SelectItem key={theme.id} value={theme.id}>
                  <div className="flex items-center gap-2">
                    <ThemePreviewBox theme={theme} size="sm" />
                    <span className="truncate">{theme.name}</span>
                  </div>
                </SelectItem>
              ))}

              {/* Dark themes */}
              {darkThemes.map((theme) => (
                <SelectItem key={theme.id} value={theme.id}>
                  <div className="flex items-center gap-2">
                    <ThemePreviewBox theme={theme} size="sm" />
                    <span className="truncate">{theme.name}</span>
                  </div>
                </SelectItem>
              ))}

              {/* Imported themes from VS Code / Cursor / Windsurf */}
              {importedThemes.length > 0 && (
                <>
                  <SelectSeparator />
                  <SelectGroup>
                    <SelectLabel className="text-meta text-muted-foreground px-2">
                      {t("settingsGeneral.appearanceTab.fromEditors")}
                    </SelectLabel>
                    {importedThemes.map((theme) => (
                      <SelectItem key={theme.id} value={theme.id}>
                        <div className="flex items-center gap-2">
                          <ThemePreviewBox theme={theme} size="sm" />
                          <span className="truncate">{theme.name}</span>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectGroup>
                </>
              )}

              {/* Loading indicator */}
              {isScanning && (
                <>
                  <SelectSeparator />
                  <div className="flex items-center gap-2 px-2 py-2 text-meta text-muted-foreground">
                    <IconSpinner className="h-3 w-3" />
                    <span>{t("settingsGeneral.appearanceTab.loadingEditorThemes")}</span>
                  </div>
                </>
              )}
            </SelectContent>
          </Select>
        </div>

        {/* Animated Light/Dark theme selectors for system mode */}
        <AnimatePresence initial={false}>
          {isSystemMode && (
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15, ease: "easeOut" }}
              className="settings-subrows"
            >
              {/* Light theme selector */}
              <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
                <div className="flex flex-col space-y-1">
                  <span className="text-caption font-medium text-foreground">
                    {t("settingsGeneral.appearanceTab.lightTheme")}
                  </span>
                  <span className="text-meta text-muted-foreground">
                    {t("settingsGeneral.appearanceTab.lightThemeHint")}
                  </span>
                </div>

                <Select
                  value={systemLightThemeId}
                  onValueChange={handleSystemLightThemeChange}
                >
                  <SelectTrigger className="w-auto px-2">
                    <div className="flex items-center gap-2 min-w-0 -ml-1">
                      <ThemePreviewBox theme={systemLightTheme || null} />
                      <span className="text-meta truncate">
                        {systemLightTheme?.name || t("settingsGeneral.appearanceTab.choose")}
                      </span>
                    </div>
                  </SelectTrigger>
                  <SelectContent>
                    {lightThemes.map((theme) => (
                      <SelectItem key={theme.id} value={theme.id}>
                        <div className="flex items-center gap-2">
                          <ThemePreviewBox theme={theme} size="sm" />
                          <span className="truncate">{theme.name}</span>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Dark theme selector */}
              <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
                <div className="flex flex-col space-y-1">
                  <span className="text-caption font-medium text-foreground">
                    {t("settingsGeneral.appearanceTab.darkTheme")}
                  </span>
                  <span className="text-meta text-muted-foreground">
                    {t("settingsGeneral.appearanceTab.darkThemeHint")}
                  </span>
                </div>

                <Select
                  value={systemDarkThemeId}
                  onValueChange={handleSystemDarkThemeChange}
                >
                  <SelectTrigger className="w-auto px-2">
                    <div className="flex items-center gap-2 min-w-0 -ml-1">
                      <ThemePreviewBox theme={systemDarkTheme || null} />
                      <span className="text-meta truncate">
                        {systemDarkTheme?.name || t("settingsGeneral.appearanceTab.choose")}
                      </span>
                    </div>
                  </SelectTrigger>
                  <SelectContent>
                    {darkThemes.map((theme) => (
                      <SelectItem key={theme.id} value={theme.id}>
                        <div className="flex items-center gap-2">
                          <ThemePreviewBox theme={theme} size="sm" />
                          <span className="truncate">{theme.name}</span>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>


      {/* Display Options Section */}
      <div className="settings-form-section divide-y divide-border">
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.language")}</span>
            <span className="text-meta text-muted-foreground">
              {forcedLanguage ? t("settingsGeneral.appearanceTab.languageForced") : t("settingsGeneral.appearanceTab.languageHint")}
            </span>
          </div>
          <Select value={localePreference} onValueChange={(value) => setLocalePreference(value as LocalePreference)}>
            <SelectTrigger aria-label={t("settingsGeneral.appearanceTab.language")} className="w-auto px-2">
              <span className="text-meta">{localePreference === "system" ? t("settingsGeneral.appearanceTab.languageSystem") : LOCALE_META[localePreference].native}</span>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="system">{t("settingsGeneral.appearanceTab.languageSystem")}</SelectItem>
              {LOCALES.filter((l) => LOCALE_META[l].released || l === localePreference).map((l) => <SelectItem key={l} value={l}>{LOCALE_META[l].native}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="settings-row flex items-center justify-between gap-3 py-4">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.sidebarIcons")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.sidebarIconsHint")}</span>
          </div>
          <Switch aria-label={t("settingsGeneral.appearanceTab.sidebarIcons")} checked={sidebarIcons} onCheckedChange={setSidebarIcons} />
        </div>
        <div className="settings-row flex items-center justify-between gap-3 py-4">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.statusBar")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.statusBarHint")}</span>
          </div>
          <Switch aria-label={t("settingsGeneral.appearanceTab.statusBar")} checked={statusBar} onCheckedChange={setStatusBar} />
        </div>
        <div className="settings-row flex items-center justify-between gap-3 py-4">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.glass")}</span>
            <span className="text-meta text-muted-foreground">{t("settingsGeneral.appearanceTab.glassHint")}</span>
          </div>
          <Switch aria-label={t("settingsGeneral.appearanceTab.glass")} checked={glass} onCheckedChange={setGlass} />
        </div>
        <div className="settings-row flex flex-col items-start justify-between gap-3 py-4 sm:flex-row sm:items-center">
          <div className="flex flex-col space-y-1">
            <span className="text-caption font-medium text-foreground">{t("settingsGeneral.appearanceTab.chatBackdrop")}</span>
            <span className="text-meta text-muted-foreground">
              {t("settingsGeneral.appearanceTab.chatBackdropHint")}
            </span>
          </div>
          <Select value={backdropChoice} onValueChange={handleBackdropChoice}>
            <SelectTrigger aria-label={t("settingsGeneral.appearanceTab.chatBackdrop")} className="w-auto px-2">
              <span className="text-meta">{t(`settingsGeneral.appearanceTab.backdropChoice.${backdropChoice}`)}</span>
            </SelectTrigger>
            <SelectContent>
              {BACKDROP_CHOICES.map((choice) => <SelectItem key={choice} value={choice}>{t(`settingsGeneral.appearanceTab.backdropChoice.${choice}`)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  )
}
