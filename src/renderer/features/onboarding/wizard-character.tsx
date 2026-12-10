import { useT } from "../../lib/i18n"
import { cn } from "../../lib/utils"
import { SnakeAnim } from "../../components/ui/snake"

/**
 * The helper that stands beside every step and says one line: the pixel snake (48 px sprite at 3x, idle loop; still under reduced
 * motion). Its picture is still a replaceable asset: drop a transparent PNG (or webp / svg) named `character` into
 * `src/renderer/assets/onboarding/` and it replaces the snake, nothing else to change.
 */
const found = import.meta.glob("../../assets/onboarding/character.{png,webp,svg}", { eager: true, query: "?url", import: "default" }) as Record<string, string>
export const CHARACTER_URL: string | null = Object.values(found)[0] ?? null

export function Character({ url = CHARACTER_URL, className }: { url?: string | null; className?: string }) {
  const t = useT()
  return (
    <div className={cn("mb-3 flex h-[150px] items-end", className)} data-character={url ? "image" : "snake"} {...(url ? null : { role: "img", "aria-label": t("onboarding.character.alt") })}>
      {url ? (
        <img src={url} alt={t("onboarding.character.alt")} draggable={false} className="h-[144px] w-auto max-w-[200px] select-none object-contain object-bottom" style={{ imageRendering: "pixelated" }} />
      ) : (
        <SnakeAnim kind="idle" size={48} scale={3} />
      )}
    </div>
  )
}
