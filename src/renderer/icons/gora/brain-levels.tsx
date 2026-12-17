import type { LucideIcon, LucideProps } from "lucide-react"
import { createGoraIcon } from "./create-icon"
import { BRAIN_TIERS, brainTierForLevel, brainTierPaths, ULTRACODE_BOLT, ULTRACODE_BRAIN } from "./brain-geometry"

const paths = (ds: string[]) => ds.map((d) => <path key={d} d={d} />)

/** One brain per fold count: BrainLevels[0] is struck out (off), the last one is the most folded. */
export const BrainLevels: LucideIcon[] = Array.from({ length: BRAIN_TIERS }, (_, tier) => createGoraIcon(`BrainLevel${tier}`, <>{paths(brainTierPaths(tier))}</>))

/** The brain of the levels with a bolt in it: thinking at full power (Ultracode). */
export const Ultracode = createGoraIcon("Ultracode", <>{paths(ULTRACODE_BRAIN)}{paths([ULTRACODE_BOLT])}</>)

/** The icon of a reasoning level (`ultra` and a missing level included). */
export function brainLevelIcon(level: string | null | undefined): LucideIcon {
  const tier = brainTierForLevel(level)
  return tier === "ultra" ? Ultracode : BrainLevels[tier]
}

/** Renders the brain for a level; the glyph changes with the level. */
export function BrainLevelGlyph({ level, ...props }: LucideProps & { level: string | null | undefined }) {
  const Icon = brainLevelIcon(level)
  return <Icon {...props} />
}
