/**
 * Brain glyphs for the reasoning levels: one silhouette, and the deeper the level the more folds (gyri) it carries.
 * Pure strings, so a contact sheet can draw the same paths the app does. 24 grid, drawn for stroke 1.75.
 *
 * Construction (left hemisphere, the right one is its mirror image about x = 12): four lobes, each a circular arc
 * with centre and radius on the 0.25 grid: (9, 6.25) r3.25, (6.5, 9.5) r3.75, (6.5, 14.5) r3.75, (9, 17.75) r3.25.
 * They meet in three cusps on the side and in a notch at the fissure, and the whole figure is symmetric about y = 12
 * as well. Every cusp carries one fold: the upper and lower ones are the outer lobe's own circle running on past the
 * cusp into the brain (60 degrees of arc, mirror images of each other), the middle one bisects its cusp with a straight
 * stroke. The densest tier adds two straight ticks across the fissure, set between the rows of the outer folds
 * (y = 8.8 / 12 / 15.2 outside, 10.4 / 13.6 inside), so the folds interlock like a comb.
 */
export const BRAIN_TIERS = 7

const OUTLINE = "M12 5A3.25 3.25 0 0 0 5.78 5.82A3.75 3.75 0 0 0 3.7 12A3.75 3.75 0 0 0 5.78 18.18A3.25 3.25 0 0 0 12 19A3.25 3.25 0 0 0 18.22 18.18A3.75 3.75 0 0 0 20.3 12A3.75 3.75 0 0 0 18.22 5.82A3.25 3.25 0 0 0 12 5Z"
const FISSURE = "M12 5V19"
/** The fissure of the lightest brain: only its two ends, at the notches. */
const NOTCHES = ["M12 5V9", "M12 15V19"]
/** Fold pairs (left, right), in the order the tiers add them. */
const FOLD_MIDDLE = ["M3.7 12H7.5", "M20.3 12H16.5"]
const FOLD_UPPER = ["M5.78 5.82A3.25 3.25 0 0 0 7.02 8.82", "M18.22 5.82A3.25 3.25 0 0 1 16.98 8.82"]
const FOLD_LOWER = ["M5.78 18.18A3.25 3.25 0 0 1 7.02 15.18", "M18.22 18.18A3.25 3.25 0 0 0 16.98 15.18"]
const FOLD_INNER_UPPER = ["M12 10.4H9.75", "M12 10.4H14.25"]
const FOLD_INNER_LOWER = ["M12 13.6H9.75", "M12 13.6H14.25"]
/** Off: the bare outline, cut where the full-diagonal slash passes (0.75 units clear on each side), so the strokes never touch. */
const OFF_OUTLINE = ["M3.59 7.13A3.75 3.75 0 0 0 3.7 12A3.75 3.75 0 0 0 5.78 18.18A3.25 3.25 0 0 0 12 19A3.25 3.25 0 0 0 16.87 20.41", "M20.41 16.87A3.75 3.75 0 0 0 20.3 12A3.75 3.75 0 0 0 18.22 5.82A3.25 3.25 0 0 0 12 5A3.25 3.25 0 0 0 7.13 3.59"]
const OFF_SLASH = "M3 3L21 21"

const TIERS: string[][] = [
  [...OFF_OUTLINE, OFF_SLASH],
  [OUTLINE, ...NOTCHES],
  [OUTLINE, FISSURE],
  [OUTLINE, FISSURE, ...FOLD_MIDDLE],
  [OUTLINE, FISSURE, ...FOLD_UPPER, ...FOLD_MIDDLE],
  [OUTLINE, FISSURE, ...FOLD_UPPER, ...FOLD_MIDDLE, ...FOLD_LOWER],
  [OUTLINE, FISSURE, ...FOLD_UPPER, ...FOLD_MIDDLE, ...FOLD_LOWER, ...FOLD_INNER_UPPER, ...FOLD_INNER_LOWER],
]

/** How many folds each hemisphere of a tier carries (0 for the three unfolded ones). */
export const BRAIN_FOLDS = [0, 0, 0, 1, 2, 3, 5]

/** The drawn paths of a tier: 0 = struck out (off), 1 = bare brain, 2 = + fissure, 3…6 = more folds each step. */
export function brainTierPaths(tier: number): string[] {
  return TIERS[Math.max(0, Math.min(BRAIN_TIERS - 1, Math.round(tier)))]
}

/**
 * Ultracode: the brain of the levels at its full size (the same outline, so it reads as the top of the same row), bare,
 * with a bolt where the fissure and the folds would be. The bolt is three straight
 * strokes, point-symmetric about the centre (12, 12): down to the left, a level jog to the right, down to the left.
 */
export const ULTRACODE_BRAIN = [OUTLINE]
export const ULTRACODE_BOLT = "M13.5 6.75L9.25 12H14.75L10.5 17.25"

/** Reasoning level -> how folded the brain is. «ultra» is its own glyph, the rest map to tiers. */
export function brainTierForLevel(level: string | null | undefined): number | "ultra" {
  switch (level) {
    case "ultra": return "ultra"
    case "max": return 6
    case "xhigh": return 5
    case "high": return 4
    case "medium": case "on": case null: case undefined: return 3
    case "low": return 2
    case "minimal": return 1
    case "off": case "none": return 0
    default: return 3
  }
}
