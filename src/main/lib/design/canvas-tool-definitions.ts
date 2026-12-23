/** The single definitions module of the `canvas` agent tool: both transports (Claude MCP and ACP/OpenAI) are built from it. */
import { z } from "zod"
import type { DesignRole } from "../../../shared/design"

export const CANVAS_TOOL_NAME = "canvas"

export const CANVAS_ACTIONS = ["plan", "draw", "set", "move", "delete", "dup", "align", "distribute", "fit", "component", "inst", "style", "var", "link", "bind", "get", "tokens", "check", "shot", "critic", "claim", "release", "batch"] as const
export type CanvasAction = (typeof CANVAS_ACTIONS)[number]
/** The small set for weak models: `key=value` pairs, a map instead of a picture, one-call repair. */
export const CANVAS_LITE_ACTIONS = ["draw", "set", "delete", "link", "get", "check", "shot"] as const

const GLOBAL_ONLY: readonly CanvasAction[] = ["var", "style", "component"]
/** What a role may call: a task agent draws and edits its own boards but does not change the shared tokens, styles and components. */
export const CANVAS_ROLE_ACTIONS: Record<DesignRole, readonly CanvasAction[]> = {
  orchestrator: CANVAS_ACTIONS,
  task: CANVAS_ACTIONS.filter((a) => !GLOBAL_ONLY.includes(a)),
}
export function canvasActionsFor(role: DesignRole, lite = false): readonly CanvasAction[] {
  const own = CANVAS_ROLE_ACTIONS[role]
  return lite ? own.filter((a) => (CANVAS_LITE_ACTIONS as readonly string[]).includes(a)) : own
}

// i18n-ignore: instructions for the model
export const CANVAS_TOOL_DESCRIPTION =
  "Draw and edit interface screens on the project's canvas (Схема, Экраны): boards of nodes in the Figma model. You write a compact scene, you get ids, what changed and what is wrong. " + // i18n-ignore
  "Scene: one line per node, indent = child: <type> [#id] [name] [\"text\"] [x,y] [WxH] [key=value]. Types: frame row col grid rect ellipse line text img group comp. " +
  "Keys: w=fill|hug|N h= gap= pad=m|16|v,h|t,r,b,l jc=start|center|end|between ai= wrap grow fill=#hex|$token|lin(90,#a,#b)|rad(#a,#a/0)|img:<path>/cover|contain|tile stroke=#c/2/in r=l|12 op= shadow=soft|float|0,4,12,#0003 blur= bblur=(glass) blend=screen|multiply|overlay|soft-light|color rot= mask t=title|h|body|label|sub|cap, for pages also mega|hero|h1|display (or font=/800/160/150; no family = the brand's fonts, which Gora loads itself; any Google family by name) c= ta= lines= icon=home go=screen:app/slug|back|url:.. anim=push-left bind=\"POST /api/x\" role= hide; any Figma field also works (layoutMode=HORIZONTAL), raw={json} as the way out. " +
  "Size words: pad/gap xs s m l xl 2xl (4 8 12 16 24 32), r s m l xl full. Colours are tokens $bg $fg $muted $surface $surface2 $border $accent $accentSoft $accentFg $danger $success $warning $overlay (light and dark follow; $danger/0.12 is a tint). Pictures: img:<path of a file in this project, as generate_image saved it>; the tool stores it in the canvas; several fills are layers: fill=img:a.png/cover,lin(180,#0000,#000c); img:gora:grain/tile is film grain; an .svg you wrote works too (logos, emblems, illustrations). A page with no pictures is unfinished: generate them. A col child fills its width, a text wraps; x,y inside row/col makes the node absolute. " +
  // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
  "Place kit components, do not build buttons or rows from rects: one line is a finished element, states are keys (disabled selected loading focus). comp Screen \"Чаты\" tabs=home:Главная,message:Чаты active=1 fab=plus (your lines go into its body); comp Button \"Войти\" wide kind=secondary icon=plus; ListRow \"Склад\" sub= icon=folder chev switch; Input label error; Chip; Badge; Avatar; SectionHeader; AppBar; TabBar; Sheet; Dialog; Bubble; Composer; EmptyState; Banner; Skeleton ...: get {format:kit} lists all with their keys and the icons. " +
  // i18n-ignore: agent-facing text and Russian kit defaults, not interface text
  "Actions: plan {plan:{..}} FIRST: who comes, what they want and fear, the promise, at most 5 places, the blocks of each screen with their why (a new screen is refused without it; plan with nothing shows it); draw {scene, board?, into?}: a top frame line like `frame #login Вход 390x844 col pad=16 screen=screen:web/login` opens a new board (phone 390, web 1200), it stands in the section of its screen beside the other size (section=\"Имя\" names another one); " +
  // i18n-ignore: agent-facing text
  "set {items:[{id|sel, key=..}]} sel: #id .name type:TEXT role:button in:id; move {items:[{id,x,y,into,order}]}; delete; dup; align {ids,to:left|right|top|bottom|hcenter|vcenter}; distribute; fit {board,w,h}; component {id,name}; inst {component,into,props}; an element of a screen (card, button, row, field) is born in the UI kit: draw {scene:\"component #Card Карточка w=360 col ..\"} opens it on the page UI-кит, shot it beside the kit, then comp Карточка on the screen (hand-drawn elements and unseen components are refused there); var {items:[{name,light,dark}]}; style; link {from,to,anim}; bind {ids,props:\"bind=..\"}; " +
  "get {board?, id?, format:scene|raw|map|kit|skill}; check {board?, fix:\"safe\"} is the layout lint and records the result (errors: x,y in a flow, pad on text, content on the screen edge, overflow, overlap, text under 12px, touch under 44, clipped text, a bar that moves between boards; off-scale values warn); shot {board?} takes light and dark at scale 2 (no board: a contact sheet), the picture comes back: LOOK at it; critic {board?, brief?}: a reviewer with eyes who looks as the people of the plan, at the large and the phone board together; set {board, status:review} is refused until check has no errors, shot was taken in both themes after your last edit, the screen exists in both sizes and the critic is content; claim/release {ids}; batch {ops:[...]}. " +
  "dry:true writes nothing and shows the diff. A call is atomic: one bad line fails all, and every error comes back at once. Draw, shot, check, fix. First read the skill: get {format:skill} (it also comes with your first answer)."

// i18n-ignore: instructions for the model
export const CANVAS_TOOL_DESCRIPTION_LITE =
  "Draw interface screens on the project's canvas. draw {scene}: one line per node, indent = child: <type> [#id] [\"text\"] [WxH] [key=value]; a top line `frame #login Вход 390x844 col pad=16` is a new screen. " + // i18n-ignore
  "Types: frame row col rect ellipse text img comp. Keys: w=fill|hug|N gap= pad= fill=#hex|$token|img:<path>/cover r= t=title|body|sub c= go=screen:app/slug icon=home role=. Kit: comp Screen \"Title\" tabs=home:Home,user:Me; Button \"..\" wide; ListRow \"..\" sub icon chev; Input label placeholder; Card; AppBar; TabBar (get {format:kit} lists all). " +
  "set {id, props:\"fill=$surface w=fill\"}; delete {id}; link {from, to}; get {board, format:map} lists nodes with their boxes (format:kit lists the kit); check {fix:\"safe\"} finds and repairs problems; shot {board} takes light and dark pictures, returns their paths; set {board, status:review} needs a clean check and a shot first. Before the first board: get {format:skill}."

const rec = z.record(z.string(), z.unknown())

/** The input shape; the same object is used by both transports. */
export const canvasToolShape: z.ZodRawShape = {
  action: z.enum(CANVAS_ACTIONS),
  /** A board: its id, its name or its screen key. */
  board: z.string().max(200).optional(),
  /** draw: the node the scene goes into (default: a new board, or the root of `board`). */
  into: z.string().max(120).optional(),
  scene: z.string().max(60_000).optional(),
  id: z.string().max(200).optional(),
  ids: z.array(z.string().max(200)).max(200).optional(),
  /** A selector instead of ids: `#id`, `.name`, `type:TEXT`, `role:button`, `in:id`, `text:part`, words are AND-ed. */
  sel: z.string().max(300).optional(),
  /** `key=value ...` (or an object) for set, link, bind, inst. */
  props: z.union([z.string().max(4000), rec]).optional(),
  /** Several targets at once: [{id|sel, ...keys}] (set, move, var, style, link, bind). */
  items: z.array(rec).max(200).optional(),
  /** batch: the calls to run in order, all or nothing. */
  ops: z.array(rec).max(60).optional(),
  to: z.string().max(300).optional(),
  from: z.union([z.string().max(200), z.array(z.string().max(200)).max(100)]).optional(),
  name: z.string().max(200).optional(),
  component: z.string().max(200).optional(),
  dry: z.boolean().optional(),
  /** The `rev` of the board you last saw: the call is refused if the board changed since. */
  base: z.string().max(40).optional(),
  format: z.enum(["scene", "raw", "map", "kit", "skill"]).optional(),
  fix: z.literal("safe").optional(),
  marks: z.boolean().optional(),
  /** shot: all the boards in one picture (the default when no board is named). */
  sheet: z.boolean().optional(),
  /** shot: the pixel ratio, 1..3 (default 2). */
  scale: z.number().min(1).max(3).optional(),
  /** plan: who comes, the promise, the places, the blocks of each screen with their reason (merged into what is stored). */
  plan: rec.optional(),
  /** critic: what the screens are for, a few words. */
  brief: z.string().max(3000).optional(),
  /** set {board, status}: `review` is refused without a clean check and a picture in both themes. */
  status: z.enum(["draft", "review", "approved"]).optional(),
  theme: z.enum(["light", "dark"]).optional(),
  w: z.number().optional(),
  h: z.number().optional(),
  /** move: a place (x, y), a shift (dx, dy), a new parent (into) or a position among siblings (index, order). */
  x: z.union([z.number(), z.string().max(40)]).optional(),
  y: z.union([z.number(), z.string().max(40)]).optional(),
  dx: z.union([z.number(), z.string().max(40)]).optional(),
  dy: z.union([z.number(), z.string().max(40)]).optional(),
  index: z.union([z.number(), z.string().max(40)]).optional(),
  order: z.string().max(40).optional(),
}

const LITE_FIELDS = ["action", "board", "into", "scene", "id", "ids", "sel", "props", "to", "from", "format", "fix", "marks", "theme", "dry", "sheet", "status"] as const
export const canvasToolShapeLite: z.ZodRawShape = {
  ...Object.fromEntries(LITE_FIELDS.map((k) => [k, canvasToolShape[k]!])),
  action: z.enum(CANVAS_LITE_ACTIONS),
}
export const canvasShapeFor = (lite: boolean): z.ZodRawShape => (lite ? canvasToolShapeLite : canvasToolShape)
export const canvasDescriptionFor = (lite: boolean): string => (lite ? CANVAS_TOOL_DESCRIPTION_LITE : CANVAS_TOOL_DESCRIPTION)
