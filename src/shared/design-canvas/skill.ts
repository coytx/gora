/**
 * The skill «Макеты на холсте» (canvas-design, HARNESS-DIAG П6): the process and the craft rules of an agent that draws screens on the
 * canvas. Loaded on demand, not in every turn: `canvas get {format:skill}` returns it, and the tool hands it over once per chat with the
 * first answer. The critic reads the same rule list (`CANVAS_CRAFT_RULES`), so the author and the reviewer hold one standard. Pure TypeScript.
 */

export const CANVAS_SKILL_ID = "canvas-design"

// i18n-ignore: agent-facing text; the example content is in the owner's language
export const CANVAS_PROCESS: readonly string[] = [
  "Users, jobs, flows. Who uses it and where (one hand, on the move, a minute at a time), the 3 main jobs, each as a flow of 3-6 steps. Write it in 5-8 lines in the chat before any pixel.",
  "Information architecture. The screen list, one line each: first, second, third thing on it and the ONE primary action. The map of transitions (go=screen:app/slug) and the navigation: one tab bar, same on every board. One realistic data set (names, numbers, times) for all boards.",
  "ONE key screen, the one the app lives on, built from kit components. Nothing else yet.",
  "shot it and LOOK at the picture. Critique the picture, not your memory: straight left edge, even rhythm, one accent, bottom bar at the bottom, no empty half, same things look the same. Fix, check, shot again.",
  "The remaining screens: copy the lines of the key screen, change the content. Wire go= links.",
  "States of every list and form: empty, loading, error, offline (and a long text). EmptyState, Skeleton, Banner kind=offline|error, Input error=.. as boards or variants.",
  "Finish: check has 0 errors (warnings fixed or reasoned), shot in both themes (contact sheet), critic; fix every blocker and major; then set {board, status:review}.",
]

// i18n-ignore: agent-facing text
export const CANVAS_CRAFT_RULES: readonly string[] = [
  "Kit first: comp Screen/ListRow/Button/Input/Chip/Sheet/EmptyState..., not rects and hand-built rows. A raw frame is for layout only (row, col, gap, pad).",
  "Size words only: pad=m gap=s r=xl shadow=soft t=sub. No loose numbers (10, 14, 22) and no font= by hand; grid of 8 (4 for small gaps); screen margin 16, blocks 24 apart.",
  "Type scale of 4 sizes: t=title, h, body, sub/cap; at most 3 weights; nothing under 13 (12 is the floor, only for badges).",
  "One primary action per screen (one accent button); the rest secondary, ghost or text. Accent colour marks the action and one state, never decoration; status is also an icon or a word.",
  "Touch targets 44 px or more with room around; the main action in the thumb zone (bottom third), a FAB in the bottom right above the bar, never in the flow.",
  "Navigation the same on every board: same bar, same place, same icons, one icon one meaning, an unknown icon gets a label.",
  "Real content in the owner's language: names, numbers, times; never lorem, never an invented fact about the owner. The same data on all boards.",
  "Contrast 4.5:1 for text; use $tokens for colour so both themes follow; look at both themes.",
  "Icons: one name, one meaning, from the Gora set (get {format:kit} lists them); an icon with an unfamiliar meaning gets a label; none fits: say so, do not substitute.",
  "Lists are edge-to-edge rows (ListRow line) with 56-64 px height; cards only when rows are not enough.",
]

// i18n-ignore: agent-facing text
export const CANVAS_MOBILE_PATTERNS: readonly string[] = [
  "Tab bar: 3-5 items, icon+label, the current one in accent; deeper screens (back in AppBar) hide it or keep it, but the same on all.",
  "A sheet (comp Sheet) for choices and actions on top of a screen, a Dialog only for a destructive or blocking question. Pick lists are sheets, not new screens.",
  "Forms: labels above fields, one column, wide buttons, the primary at the bottom, errors under the field in words.",
  "Empty list: what belongs here and one action. Loading: Skeleton of the same shape. Offline: a Banner on top, saved data stays.",
]

// i18n-ignore: agent-facing text; the content is in the owner's language
export const CANVAS_SKILL_EXAMPLE = `comp Screen "Чаты" tabs="home:Главная,message:Чаты:3,star:Пространства,calendar:План" active=1 fab=plus actions=search status
  frame col pad=12,16 w=fill
    comp Segmented items="Все,Ждут,В работе" active=0
  comp SectionHeader "Ждут вас" count=1
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=1 line go=screen:app/chat
  comp SectionHeader "Сегодня"
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line go=screen:app/chat
  comp ListRow "Экспорт CSV" sub="Готово, файл в Файлах" icon=file-text meta="Вчера" line go=screen:app/chat`

// i18n-ignore: agent-facing text
export const CANVAS_SHEET_LOOKS: readonly string[] = [
  "the left edge is straight and the margins equal (16)",
  "the rhythm of gaps is even: 8 inside a group, 24 between groups",
  "one accent per screen, one primary button",
  "the bottom bar sits at the bottom and does not move between boards",
  "no half-empty screen, no clipped or overlapping text",
  "the same element looks the same on every board",
  "dark theme: nothing lost, text readable",
]

const numbered = (xs: readonly string[]): string => xs.map((x, i) => `${i + 1}. ${x}`).join("\n")
const bullets = (xs: readonly string[]): string => xs.map((x) => `- ${x}`).join("\n")

/** The whole skill, about 1.6k tokens. A stable text: no per-turn value in it. */
// i18n-ignore: agent-facing text
export const CANVAS_SKILL = `# Skill ${CANVAS_SKILL_ID}: screens on the canvas
Do the steps in this order; a later step before the earlier one is the usual cause of ugly boards.
## Process
${numbered(CANVAS_PROCESS)}
## Craft rules (check and critic hold you to them)
${bullets(CANVAS_CRAFT_RULES)}
## What to look at on the picture or the sheet
${bullets(CANVAS_SHEET_LOOKS)}
## Mobile patterns
${bullets(CANVAS_MOBILE_PATTERNS)}
## Example: the key screen in 7 lines (390 wide, one draw; shot it next)
${CANVAS_SKILL_EXAMPLE}
Then: shot, look, fix. Empty variant: the same comp Screen with comp EmptyState "Чатов пока нет" icon=message text=".." action="Новый чат" in its body. get {format:kit} lists the keys of every component.`
