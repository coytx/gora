/**
 * The app kit, second generation: components that expand into plain frames. One line of the scene (`comp ListRow "Склад" sub="12 файлов"
 * icon=folder chev`) becomes the finished element, with the spacing, type, colours and states of the desktop Gora, so a screen is 10-15
 * lines and still looks designed. Colours are tokens, so light and dark follow.
 *
 * A macro is a function of its keys and flags to scene text. `@slot` in that text is where the children of the line go, `@abs` is where
 * the overlays among them (Sheet, Dialog, Fab, Toast, anything with `abs`) go. The first string of the line (`comp Button "Войти"`) is the
 * macro's main text (`_`). States are keys or flags, not other components: `disabled`, `loading`, `pressed`, `selected`, `focus` or `state=`.
 * Pure TypeScript.
 */
import type { SceneParent } from "../compact"

export interface MacroArgs {
  kv: Map<string, string>
  flags: Set<string>
  parent: SceneParent | null
  /** A key's value; a missing or empty one is undefined. */
  get(key: string): string | undefined
  /** A flag (`wide`) or a key given with a value (`wide=1`) that is not `0`, `no` or `off`. */
  has(key: string): boolean
  /** The state of the element: `state=` or one of the state flags. */
  state(): string | undefined
}
export type MacroOut = { scene: string } | { error: string; hint?: string }
export interface Macro { reads: readonly string[]; build(a: MacroArgs): MacroOut }

const q = (s: string): string => JSON.stringify(s)
const STATES = ["disabled", "loading", "pressed", "selected", "focus", "error"] as const

// i18n-ignore: agent-facing text and Russian kit defaults, not interface text
const RU = {
  button: "Кнопка", // i18n-ignore
  send: "Отправить", // i18n-ignore
  title: "Заголовок", // i18n-ignore
  field: "Поле", // i18n-ignore
  tabs: "home:Главная,search:Поиск,user:Профиль", // i18n-ignore
  search: "Поиск", // i18n-ignore
  placeholder: "Введите", // i18n-ignore
  compose: "Сообщение", // i18n-ignore
  question: "Вопрос", // i18n-ignore
  chip: "Метка", // i18n-ignore
  empty: "Пока пусто", // i18n-ignore
  options: "Да|Нет", // i18n-ignore
  toast: "Готово", // i18n-ignore
  dialog: "Подтвердите", // i18n-ignore
  cancel: "Отмена", // i18n-ignore
}

/** A line with children: the children are indented under it. Falsy children are skipped. */
function node(line: string, ...kids: Array<string | false | null | undefined>): string {
  return [line, ...kids.filter((k): k is string => !!k).flatMap((k) => k.split("\n").map((l) => `  ${l}`))].join("\n")
}
const icon = (name: string, size: number, color: string, extra = ""): string => `frame n=${name} ${size}x${size} icon=${name} stroke=${color}${extra ? ` ${extra}` : ""}`
const text = (value: string, style: string, extra = ""): string => `text ${q(value)} ${style}${extra ? ` ${extra}` : ""}`
const pick = <T>(table: Record<string, T>, v: string | undefined, dflt: string): { key: string; value: T } | null => {
  const key = (v ?? dflt).toLowerCase()
  return table[key] === undefined ? null : { key, value: table[key]! }
}
const bad = (what: string, v: string | undefined, table: Record<string, unknown>): MacroOut => ({ error: `${what}=${v} does not exist`, hint: `${what}: ${Object.keys(table).join(", ")}` })
const initials = (s: string): string => s.trim().split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).slice(0, 2).map((w) => w.match(/[\p{L}\p{N}]/u)![0]).join("").toUpperCase() || "?"
const list = (v: string | undefined, sep: string): string[] => (v ?? "").split(sep).map((s) => s.trim()).filter(Boolean)
const dim = (v: string | undefined, dflt: number): number => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : dflt }

// ---- buttons ----
interface ButtonKind { fill: string; fg: string; stroke?: string }
const BUTTON_KINDS: Record<string, ButtonKind> = {
  primary: { fill: "$accent", fg: "$accentFg" },
  secondary: { fill: "$surface", fg: "$fg", stroke: "$border/1/in" },
  ghost: { fill: "none", fg: "$accent" },
  danger: { fill: "$danger", fg: "$accentFg" },
  soft: { fill: "$accentSoft", fg: "$accent" },
}
const BUTTON_SIZES: Record<string, { h: number; padX: number; font: number; r: string; icon: number }> = {
  s: { h: 44, padX: 14, font: 14, r: "m", icon: 18 },
  m: { h: 48, padX: 20, font: 16, r: "l", icon: 20 },
  l: { h: 56, padX: 24, font: 17, r: "l", icon: 22 },
}
/** The same sizes for a mouse, on a page of 900 px and wider (the flag `web`, set by itself there). */
const BUTTON_SIZES_WEB: typeof BUTTON_SIZES = {
  s: { h: 32, padX: 12, font: 13, r: "s", icon: 16 },
  m: { h: 36, padX: 16, font: 14, r: "m", icon: 16 },
  l: { h: 44, padX: 20, font: 16, r: "m", icon: 18 },
}
/** Opacity of a state; a pressed element is a notch darker (its own colour is kept), a disabled one is faded. */
const STATE_OPACITY: Record<string, number> = { disabled: 0.4, loading: 0.85, pressed: 0.82 }

const button: Macro = {
  reads: ["_", "label", "title", "kind", "size", "icon", "wide", "web", "state", ...STATES],
  build(a) {
    const kind = pick(BUTTON_KINDS, a.get("kind"), "primary")
    if (!kind) return bad("kind", a.get("kind"), BUTTON_KINDS)
    const size = pick(a.has("web") ? BUTTON_SIZES_WEB : BUTTON_SIZES, a.get("size"), "m")
    if (!size) return bad("size", a.get("size"), BUTTON_SIZES)
    const { fill, fg, stroke } = kind.value
    const sz = size.value
    const st = a.state()
    const label = a.get("_") ?? a.get("label") ?? a.get("title") ?? RU.button
    const op = st && STATE_OPACITY[st] !== undefined ? ` op=${STATE_OPACITY[st]}` : ""
    const ic = a.get("icon")
    return {
      scene: node(
        `row n=Button jc=center ai=center gap=${sz.font <= 14 ? 6 : 8} pad=0,${sz.padX} h=${sz.h} r=${sz.r} fill=${fill}${stroke ? ` stroke=${stroke}` : ""} role=button w=${a.has("wide") ? "fill" : "hug"}${op}`,
        st === "loading" && icon("loader", sz.icon, fg),
        ic && st !== "loading" && icon(ic, sz.icon, fg),
        text(label, `t=btn size=${sz.font} c=${fg}`, "auto=wh"),
      ),
    }
  },
}

const iconButton: Macro = {
  reads: ["icon", "kind", "size", "web", "state", ...STATES],
  build(a) {
    const ic = a.get("icon")
    if (!ic) return { error: "IconButton needs icon=<name>" }
    const kinds: Record<string, { fill: string; fg: string }> = { ghost: { fill: "none", fg: "$fg" }, soft: { fill: "$surface2", fg: "$fg" }, primary: { fill: "$accent", fg: "$accentFg" }, danger: { fill: "$danger", fg: "$accentFg" } }
    const kind = pick(kinds, a.get("kind"), "ghost")
    if (!kind) return bad("kind", a.get("kind"), kinds)
    const s = dim(a.get("size"), a.has("web") ? 36 : 44)
    const st = a.state()
    const op = st && STATE_OPACITY[st] !== undefined ? ` op=${STATE_OPACITY[st]}` : ""
    return { scene: node(`row n=${ic} ${s}x${s} jc=center ai=center r=${a.has("web") ? "m" : "full"} fill=${kind.value.fill} role=button${op}`, icon(ic, s >= 40 ? 24 : a.has("web") ? 18 : 20, kind.value.fg)) }
  },
}

// ---- fields ----
const input: Macro = {
  reads: ["label", "value", "placeholder", "hint", "error", "icon", "trail", "web", "state", ...STATES],
  build(a) {
    const st = a.state() ?? (a.get("error") ? "error" : undefined)
    const stroke = st === "error" ? "$danger/1.5/in" : st === "focus" ? "$accent/2/in" : "$border/1/in"
    const value = a.get("value") ?? a.get("_")
    const ic = a.get("icon"), trail = a.get("trail")
    const hint = a.get("error") ?? a.get("hint")
    const label = a.get("label"), web = a.has("web")
    return {
      scene: node(
        "col n=Input gap=6",
        label && text(label, "t=label c=$fg"),
        node(
          `row n=Field ai=center gap=8 pad=0,${web ? 12 : 14} h=${web ? 40 : 48} r=${web ? "m" : "l"} fill=${st === "disabled" ? "$surface2" : "$bg"} stroke=${stroke} role=input${st === "disabled" ? " op=0.6" : ""}`,
          ic && icon(ic, web ? 16 : 20, "$muted"),
          text(value ?? a.get("placeholder") ?? RU.placeholder, `t=body${web ? " size=14" : ""} c=${value !== undefined ? "$fg" : "$muted"} w=fill`),
          trail && icon(trail, 20, "$muted"),
        ),
        hint && text(hint, `t=cap c=${st === "error" ? "$danger" : "$muted"}`),
      ),
    }
  },
}

const search: Macro = {
  reads: ["_", "placeholder", "value", "focus", "web"],
  build(a) {
    const value = a.get("value"), web = a.has("web")
    return { scene: node(`row n=Search ai=center gap=8 pad=0,${web ? 12 : 14} h=${web ? 36 : 44} r=${web ? "m" : "full"} fill=$surface2 role=input${a.has("focus") ? " stroke=$accent/2/in" : ""}`, icon("search", web ? 16 : 20, "$muted"), text(value ?? a.get("_") ?? a.get("placeholder") ?? RU.search, `t=body${web ? " size=14" : ""} c=${value ? "$fg" : "$muted"} w=fill`)) }
  },
}

// ---- small things ----
const chip: Macro = {
  reads: ["_", "label", "on", "icon", "count", "selected", "disabled", "web"],
  build(a) {
    const on = a.has("on") || a.has("selected")
    const fg = on ? "$accentFg" : "$fg"
    const ic = a.get("icon"), count = a.get("count")
    return {
      scene: node(
        `row n=Chip w=hug jc=center ai=center gap=6 pad=0,${a.has("web") ? 12 : 14} h=${a.has("web") ? 32 : 36} r=full ${on ? "fill=$accent" : "fill=$surface stroke=$border/1/in"} role=chip${a.has("disabled") ? " op=0.4" : ""}`,
        ic && icon(ic, 16, fg),
        text(a.get("_") ?? a.get("label") ?? RU.chip, `t=label c=${fg}${on ? " weight=600" : ""}`, "auto=wh"),
        count && text(count, `t=cap size=13 c=${on ? "$accentFg/0.8" : "$muted"}`, "auto=wh"),
      ),
    }
  },
}

const BADGE_KINDS: Record<string, { fill: string; fg: string }> = {
  accent: { fill: "$accent", fg: "$accentFg" }, success: { fill: "$success/0.16", fg: "$success" }, warning: { fill: "$warning/0.16", fg: "$warning" },
  danger: { fill: "$danger", fg: "$accentFg" }, muted: { fill: "$surface2", fg: "$muted" },
}
const badge: Macro = {
  reads: ["_", "label", "kind"],
  build(a) {
    const kind = pick(BADGE_KINDS, a.get("kind"), "accent")
    if (!kind) return bad("kind", a.get("kind"), BADGE_KINDS)
    return { scene: node(`row n=Badge w=hug jc=center ai=center minw=20 h=20 pad=0,6 r=full fill=${kind.value.fill}`, text(a.get("_") ?? a.get("label") ?? "1", `font=Geist/600/12/16 c=${kind.value.fg}`, "auto=wh")) }
  },
}

const AVATAR_KINDS: Record<string, { fill: string; fg: string }> = { soft: { fill: "$accentSoft", fg: "$accent" }, accent: { fill: "$accent", fg: "$accentFg" }, muted: { fill: "$surface2", fg: "$muted" } }
const avatar: Macro = {
  reads: ["_", "label", "text", "name", "size", "kind", "dot"],
  build(a) {
    const kind = pick(AVATAR_KINDS, a.get("kind"), "soft")
    if (!kind) return bad("kind", a.get("kind"), AVATAR_KINDS)
    const s = dim(a.get("size"), 40)
    const who = a.get("_") ?? a.get("label") ?? a.get("text") ?? a.get("name") ?? "?"
    const dotColor = ({ ok: "$success", warn: "$warning", err: "$danger", idle: "$muted" } as Record<string, string>)[a.get("dot") ?? "ok"] ?? "$success"
    return {
      scene: node(
        `row n=Avatar jc=center ai=center ${s}x${s} r=full fill=${kind.value.fill}`,
        text(who.length > 2 ? initials(who) : who, `font=Geist/600/${s <= 32 ? 12 : s <= 44 ? 16 : 20}/${s <= 32 ? 16 : s <= 44 ? 20 : 24} c=${kind.value.fg}`, "auto=wh"),
        a.has("dot") && `frame n=Dot abs ${s - 12},${s - 12} 12x12 r=full fill=${dotColor} stroke=$bg/2/out`,
      ),
    }
  },
}

const divider: Macro = {
  reads: ["inset"],
  build(a) { return { scene: a.has("inset") ? node("row n=Divider pad=0,0,0,16", "rect h=1 w=fill fill=$border") : "rect n=Divider h=1 w=fill fill=$border" } },
}

const statusDot: Macro = {
  reads: ["_", "label", "kind"],
  build(a) {
    const kinds: Record<string, string> = { ok: "$success", warn: "$warning", err: "$danger", idle: "$muted", run: "$accent" }
    const kind = pick(kinds, a.get("kind"), "ok")
    if (!kind) return bad("kind", a.get("kind"), kinds)
    const label = a.get("_") ?? a.get("label")
    return { scene: node("row n=StatusDot w=hug ai=center gap=6", `ellipse 8x8 fill=${kind.value}`, label && text(label, "t=cap", "auto=wh")) }
  },
}

// ---- rows ----
/** The switch is a 46x28 track inside a 52x44 touch box (the box is the pressable). */
const switchKnob = (on: boolean): string => node("row n=SwitchHit 52x44 jc=center ai=center role=switch", node(`row n=Switch 46x28 ai=center pad=2 r=full fill=${on ? "$accent" : "$border"} jc=${on ? "end" : "start"}`, "ellipse 24x24 fill=#ffffff shadow=soft"))
const listRow: Macro = {
  reads: ["web", "_", "title", "sub", "meta", "value", "badge", "icon", "avatar", "chev", "switch", "kind", "line", "state", ...STATES],
  build(a) {
    const kinds = ["plain", "card"]
    const kind = a.get("kind") ?? "plain"
    if (!kinds.includes(kind)) return bad("kind", kind, { plain: 1, card: 1 })
    const st = a.state()
    const ic = a.get("icon"), av = a.get("avatar"), meta = a.get("meta") ?? a.get("value"), badgeText = a.get("badge")
    const sw = a.get("switch"), web = a.has("web")
    const bg = st === "selected" ? "$accentSoft" : st === "pressed" ? "$surface2" : kind === "card" ? "$bg" : "none"
    const frame = kind === "card" ? `r=l stroke=$border/1/in` : a.has("line") ? "stroke=$border/1/in sides=0,0,1,0" : ""
    return {
      scene: node(
        `row n=ListRow ai=center gap=12 pad=${web ? "8,12" : "10,16"} minh=${web ? 44 : 56} w=fill fill=${bg}${frame ? ` ${frame}` : ""} role=link${st === "disabled" ? " op=0.4" : ""}`,
        ic && node(`row n=Lead ${web ? "32x32" : "40x40"} jc=center ai=center r=${web ? "m" : "l"} fill=$surface2`, icon(ic, web ? 18 : 22, st === "selected" ? "$accent" : "$fg")),
        av && `comp Avatar ${q(av)} size=${web ? 32 : 40}`,
        node("col n=Text gap=2 w=fill", text(a.get("_") ?? a.get("title") ?? RU.title, `t=body${web ? " size=14" : ""} weight=500 c=$fg`), a.get("sub") && text(a.get("sub")!, "t=sub")),
        meta && text(meta, "t=sub", "auto=wh"),
        badgeText && `comp Badge ${q(badgeText)}`,
        a.has("chev") && icon("chevron-right", 20, "$muted"),
        sw !== undefined && switchKnob(sw !== "off" && sw !== "0"),
        a.has("switch") && sw === undefined && switchKnob(true),
      ),
    }
  },
}

const sectionHeader: Macro = {
  reads: ["_", "title", "action", "count", "web"],
  build(a) {
    const count = a.get("count")
    return {
      scene: node(
        `row n=SectionHeader ai=center gap=8 pad=${a.has("web") ? "0" : a.get("action") ? "8,16,0,16" : "16,16,8,16"} w=fill`,
        text(a.get("_") ?? a.get("title") ?? RU.title, "t=h", "auto=wh"),
        count && text(count, "t=sub", "auto=wh"),
        node("row n=Fill w=fill h=1"),
        a.get("action") && node(`row n=Action h=${a.has("web") ? 32 : 44} minw=44 jc=end ai=center role=link`, text(a.get("action")!, "t=label c=$accent", "auto=wh")),
      ),
    }
  },
}

// ---- containers ----
const CARD_KINDS: Record<string, string> = { outline: "fill=$bg stroke=$border/1/in", flat: "fill=$surface", raised: "fill=$bg shadow=soft" }
const card: Macro = {
  reads: ["kind"],
  build(a) {
    const kind = pick(CARD_KINDS, a.get("kind"), "outline")
    if (!kind) return bad("kind", a.get("kind"), CARD_KINDS)
    return { scene: node(`col n=Card gap=12 pad=16 w=fill r=xl ${kind.value}`, "@slot") }
  },
}
const section: Macro = {
  reads: ["_", "title"],
  build(a) { return { scene: node("col n=Section gap=12 w=fill", (a.get("_") ?? a.get("title")) && text((a.get("_") ?? a.get("title"))!, "t=h"), "@slot") } },
}

// ---- bars ----
const appBar: Macro = {
  reads: ["_", "title", "sub", "back", "actions"],
  build(a) {
    const actions = list(a.get("actions"), ",")
    const title = a.get("_") ?? a.get("title") ?? RU.title
    const sub = a.get("sub")
    return {
      scene: node(
        `row n=AppBar ai=center gap=4 pad=0,8,0,${a.has("back") ? 4 : 16} w=fill h=56`,
        a.has("back") && "comp IconButton icon=arrow-left go=back n=Back",
        sub
          ? node("col n=Heading gap=0 w=fill", text(title, "t=title size=20 lh=26", ""), text(sub, "t=cap"))
          : text(title, "t=title size=22 lh=28 w=fill"),
        ...actions.map((x) => `comp IconButton icon=${x}`),
      ),
    }
  },
}

const tabBar: Macro = {
  reads: ["items", "tabs", "active", "labels"],
  build(a) {
    const items = list(a.get("items") ?? a.get("tabs") ?? RU.tabs, ",")
    const active = Number(a.get("active") ?? "0")
    const labels = a.get("labels") ?? "all"
    if (!["active", "all", "none"].includes(labels)) return bad("labels", labels, { active: 1, all: 1, none: 1 })
    return {
      scene: node(
        "row n=TabBar w=fill pad=6,8,24,8 jc=between fill=$bg stroke=$border/1/in sides=1,0,0,0",
        ...items.map((it, i) => {
          const parts = it.split(":")
          const ic = parts[0]!
          const num = parts.length > 2 && /^\d+$/.test(parts[parts.length - 1]!) ? parts.pop() : undefined
          const label = parts.slice(1).join(":") || ic
          const on = i === active
          const color = on ? "$accent" : "$muted"
          return node(
            `col n=Tab-${ic} ai=center jc=center gap=2 w=fill h=48 role=tab`,
            node(`frame n=Glyph 24x24`, `frame 0,0 24x24 icon=${ic} stroke=${color}`, num && node("row n=Count 13,-4 jc=center ai=center minw=16 h=16 pad=0,4 r=full fill=$danger stroke=$bg/2/out", text(num, "font=Geist/600/12/14 c=$accentFg", "auto=wh"))),
            labels !== "none" && text(label, `font=Geist/${on ? 600 : 500}/12/16 c=${color} ta=center lines=1${labels === "active" && !on ? " op=0" : ""}`),
          )
        }),
      ),
    }
  },
}

const segmented: Macro = {
  reads: ["items", "active", "hug", "web"],
  build(a) {
    const items = list(a.get("items"), ",")
    const active = Number(a.get("active") ?? "0")
    if (!items.length) return { error: "Segmented needs items=A,B,C" }
    const web = a.has("web")
    const w = web || a.has("hug") ? "hug" : "fill"
    // the parts take a press over the full height of the track; what is seen of the picked one is a pill inside it, concentric with the track
    const d = web ? { h: 36, in: 30, inset: 3, padX: 14, r: "m", ri: "s", font: 14 } : { h: 44, in: 36, inset: 4, padX: w === "hug" ? 16 : 4, r: "l", ri: "m", font: 0 }
    return {
      scene: node(
        `row n=Segmented w=${w} h=${d.h} pad=0,${d.inset} r=${d.r} fill=$surface2`,
        ...items.map((it, i) => {
          const on = i === active
          return node(
            `row n=Seg-${i + 1} w=${w} h=${d.h} jc=center ai=center role=tab`,
            node(`row n=Pill w=${w} h=${d.in} pad=0,${d.padX} jc=center ai=center r=${d.ri}${on ? " fill=$raised shadow=soft" : ""}`, text(it, `t=label${d.font ? ` size=${d.font}` : ""} c=${on ? "$fg" : "$fg/0.68"} weight=500 lines=1`, "auto=wh")),
          )
        }),
      ),
    }
  },
}

/** Sections of a page: words on a hairline, the current one underlined. For three to seven sections of one page on the web; two or three modes of one list are a Segmented. */
const tabs: Macro = {
  reads: ["items", "active", "web"],
  build(a) {
    const items = list(a.get("items"), ",")
    const active = Number(a.get("active") ?? "0")
    const h = a.has("web") ? 40 : 48
    if (!items.length) return { error: "Tabs needs items=A,B:12,C" }
    return {
      scene: node(
        `row n=Tabs w=fill h=${h} gap=24 ai=end stroke=$border/1/in sides=0,0,1,0`,
        ...items.map((it, i) => {
          const on = i === active
          const m = /^(.*):(\d+)$/.exec(it)
          return node(
            `row n=Tab-${i + 1} w=hug h=${h} minw=44 gap=8 jc=center ai=center role=tab${on ? " stroke=$fg/2/in sides=0,0,2,0" : ""}`,
            text(m ? m[1]! : it, `t=label size=${a.has("web") ? 14 : 16} c=${on ? "$fg" : "$muted"}${on ? " weight=600" : ""}`, "auto=wh"),
            m && text(m[2]!, "t=cap c=$muted", "auto=wh"),
          )
        }),
      ),
    }
  },
}

/** A field people post with (a reply, a comment, a post, a ticket): the words, what is attached to them, a link's preview, the tools and the button. */
const editor: Macro = {
  reads: ["_", "placeholder", "value", "who", "tools", "action", "image", "files", "link", "count", "focus", "error", "web"],
  build(a) {
    const web = a.has("web")
    const value = a.get("value")
    const tools = list(a.get("tools") ?? "image,link,paperclip,at-sign", ",")
    const files = list(a.get("files"), ",")
    const image = a.get("image"), link = a.get("link"), error = a.get("error")
    const [title, host] = (link ?? "").split("|")
    const hit = web ? 32 : 44
    return {
      scene: node(
        `col n=Editor w=fill r=l fill=$raised stroke=${error ? "$danger/1.5/in" : a.has("focus") ? "$accent/2/in" : "$border/1/in"} role=input`,
        node(
          "row n=Body w=fill gap=12 pad=14,14,6,14 ai=start",
          a.get("who") && `comp Avatar ${q(a.get("who")!)} size=32`,
          node(
            `col n=Content w=fill gap=10 minh=${value ? 32 : 56} pad=5,0`,
            text(value ?? a.get("_") ?? a.get("placeholder") ?? RU.placeholder, `t=body${web ? " size=14" : ""} c=${value ? "$fg" : "$muted"} w=fill`),
            image && `rect n=Image w=fill h=180 r=m fill=img:${image}/cover`,
            link && node("row n=Link w=fill gap=10 pad=10,12 ai=center r=m fill=$surface", icon("link", 16, "$muted"), node("col w=fill gap=2", text(title!, "t=label c=$fg lines=1 w=fill"), host && text(host, "t=cap c=$muted")), icon("x", 16, "$muted")),
            files.length > 0 && node("row n=Files w=fill gap=8 wrap", ...files.map((f) => node("row n=File gap=6 pad=0,10 h=32 ai=center r=m fill=$surface", icon(/\.(png|jpe?g|webp|gif)$/i.test(f) ? "image" : "file-text", 16, "$muted"), text(f, "t=cap size=13 c=$fg", "auto=wh"), icon("x", 14, "$muted")))),
          ),
        ),
        node(
          `row n=Tools w=fill gap=${web ? 2 : 0} pad=6,8,8,${a.get("who") ? 50 : 8} ai=center`,
          ...tools.map((t) => node(`row n=${t} ${hit}x${hit} jc=center ai=center r=m role=button`, icon(t, web ? 18 : 22, "$muted"))),
          node("row n=Space w=fill h=1"),
          (error || a.get("count")) && text(error ?? a.get("count")!, `t=cap c=${error ? "$danger" : "$muted"}`, "auto=wh"),
          "row n=Gap w=8 h=1",
          `comp Button ${q(a.get("action") ?? RU.send)}${web ? " web" : " size=s"}`,
        ),
      ),
    }
  },
}

// ---- overlays ----
const sheet: Macro = {
  reads: ["_", "title"],
  build(a) {
    const title = a.get("_") ?? a.get("title")
    return {
      scene: node(
        "col n=Sheet abs 0,0 390x844 constraints=lr,tb jc=end fill=$overlay",
        node("col n=Panel w=fill gap=12 pad=8,16,28,16 r=24,24,0,0 fill=$bg shadow=float", node("row n=Handle w=fill jc=center", "rect 40x4 r=2 fill=$border"), title && text(title, "t=h"), "@slot"),
      ),
    }
  },
}
const dialog: Macro = {
  reads: ["_", "title", "text", "actions"],
  build(a) {
    const actions = list(a.get("actions") ?? `${RU.cancel}|OK`, "|")
    return {
      scene: node(
        "col n=Dialog abs 0,0 390x844 constraints=lr,tb jc=center ai=center pad=0,24 fill=$overlay",
        node(
          "col n=Card w=fill gap=8 pad=20 r=xl fill=$bg shadow=float",
          text(a.get("_") ?? a.get("title") ?? RU.dialog, "t=h"),
          a.get("text") && text(a.get("text")!, "t=sub"),
          "@slot",
          node("row n=Actions w=fill gap=8", ...actions.map((x, i) => `comp Button ${q(x)} size=m grow kind=${i === actions.length - 1 ? "primary" : "secondary"}`)),
        ),
      ),
    }
  },
}
const fab: Macro = {
  reads: ["icon", "badge"],
  build(a) {
    const b = a.get("badge")
    return { scene: node("row n=Fab abs 318,694 56x56 constraints=r,b jc=center ai=center r=full fill=$accent shadow=float role=button", icon(a.get("icon") ?? "plus", 24, "$accentFg"), b && node("row n=Count abs 34,-4 jc=center ai=center minw=20 h=20 pad=0,5 r=full fill=$danger stroke=$bg/2/out", text(b, "font=Geist/600/12/16 c=$accentFg", "auto=wh"))) }
  },
}
const toast: Macro = {
  reads: ["_", "icon"],
  build(a) { return { scene: node("row n=Toast ai=center gap=8 pad=12,16 r=full fill=$fg w=hug", a.get("icon") && icon(a.get("icon")!, 18, "$bg"), text(a.get("_") ?? RU.toast, "t=label c=$bg", "auto=wh")) } },
}

// ---- chat ----
const bubble: Macro = {
  reads: ["_", "from", "time"],
  build(a) {
    const from = a.get("from") ?? "agent"
    if (from !== "me" && from !== "agent") return bad("from", from, { me: 1, agent: 1 })
    const me = from === "me"
    const time = a.get("time")
    return {
      scene: node(
        `col n=Bubble w=fill gap=4 ai=${me ? "end" : "start"}`,
        node(`col n=Body w=hug maxw=300 pad=10,14 r=${me ? "18,18,4,18" : "18,18,18,4"} fill=${me ? "$accent" : "$surface2"}`, text(a.get("_") ?? "", `t=body c=${me ? "$accentFg" : "$fg"}`)),
        time && text(time, `t=cap ta=${me ? "right" : "left"}`),
      ),
    }
  },
}
const toolStep: Macro = {
  reads: ["_", "title", "sub", "state", "disabled", "loading", "error"],
  build(a) {
    const st = a.get("state") ?? (a.has("error") ? "error" : a.has("loading") ? "run" : "done")
    const look: Record<string, { ic: string; c: string }> = { run: { ic: "loader", c: "$accent" }, done: { ic: "check", c: "$success" }, error: { ic: "x", c: "$danger" } }
    const l = look[st]
    if (!l) return bad("state", st, look)
    return {
      scene: node("row n=ToolStep ai=center gap=10 pad=10,12 w=fill r=l fill=$surface", icon(l.ic, 20, l.c), node("col n=Text gap=0 w=fill", text(a.get("_") ?? a.get("title") ?? RU.title, "t=label"), a.get("sub") && text(a.get("sub")!, "t=cap"))),
    }
  },
}
const composer: Macro = {
  reads: ["_", "placeholder", "model", "attach"],
  build(a) {
    const model = a.get("model")
    return {
      scene: node(
        "col n=Composer w=fill gap=8 pad=14,10,10,14 r=2xl fill=$surface stroke=$border/1/in",
        text(a.get("_") ?? a.get("placeholder") ?? RU.compose, "t=body c=$muted"),
        node(
          "row n=Tools w=fill ai=center gap=4",
          (a.has("attach") || a.get("attach") === undefined) && "comp IconButton icon=paperclip size=44",
          model && node("row n=Model ai=center gap=4 pad=0,10 h=32 r=full fill=$surface2", text(model, "t=cap weight=500 c=$fg", "auto=wh"), icon("chevron-down", 14, "$muted")),
          node("row n=Fill w=fill h=1"),
          "comp IconButton icon=mic size=44",
          "comp IconButton icon=arrow-up size=44 kind=primary",
        ),
      ),
    }
  },
}
const questionCard: Macro = {
  reads: ["_", "who", "time", "options"],
  build(a) {
    const options = list(a.get("options") ?? RU.options, "|")
    const who = a.get("who") ?? "Gora"
    return {
      scene: node(
        "col n=QuestionCard w=fill gap=12 pad=16 r=xl fill=$bg stroke=$border/1/in",
        node("row n=Who ai=center gap=8", `comp Avatar ${q(who)} size=28`, text(who, "t=label", "auto=wh"), a.get("time") && text(a.get("time")!, "t=cap", "auto=wh")),
        text(a.get("_") ?? RU.question, "t=body"),
        node("col n=Options w=fill gap=8", ...options.map((o, i) => `comp Button ${q(o)} wide kind=${i === 0 ? "primary" : "secondary"}`)),
      ),
    }
  },
}

// ---- states of a screen ----
const emptyState: Macro = {
  reads: ["_", "title", "icon", "text", "action"],
  build(a) {
    return {
      scene: node(
        "col n=EmptyState ai=center gap=8 pad=40,24 w=fill",
        node("row n=Art 72x72 jc=center ai=center r=full fill=$surface2", icon(a.get("icon") ?? "inbox", 32, "$muted")),
        text(a.get("_") ?? a.get("title") ?? RU.empty, "t=h ta=center"),
        a.get("text") && text(a.get("text")!, "t=sub ta=center"),
        a.get("action") && node("row n=Gap h=8"),
        a.get("action") && `comp Button ${q(a.get("action")!)}`,
      ),
    }
  },
}
const BANNERS: Record<string, { fill: string; ic: string; c: string }> = {
  info: { fill: "$accentSoft", ic: "info", c: "$accent" }, warn: { fill: "$warning/0.14", ic: "alert", c: "$warning" },
  error: { fill: "$danger/0.12", ic: "alert-circle", c: "$danger" }, offline: { fill: "$surface2", ic: "wifi-off", c: "$muted" },
}
const banner: Macro = {
  reads: ["_", "kind", "action"],
  build(a) {
    const kind = pick(BANNERS, a.get("kind"), "info")
    if (!kind) return bad("kind", a.get("kind"), BANNERS)
    const b = kind.value
    return { scene: node(`row n=Banner ai=center gap=10 pad=${a.get("action") ? "0,14" : "10,14"} w=fill r=l fill=${b.fill}`, icon(b.ic, 20, b.c), text(a.get("_") ?? "", "t=label w=fill"), a.get("action") && node("row n=Action h=44 minw=44 jc=end ai=center role=link", text(a.get("action")!, "t=label c=$accent", "auto=wh"))) }
  },
}
const skeleton: Macro = {
  reads: ["rows", "kind", "pad"],
  build(a) {
    const rows = Math.min(12, dim(a.get("rows"), 4))
    const kind = a.get("kind") ?? "list"
    const bone = (extra: string): string => `rect ${extra} r=6 fill=$surface2`
    let row: string
    if (kind === "list") row = node("row n=Row ai=center gap=12 w=fill", "ellipse 40x40 fill=$surface2", node("col n=Lines gap=8 w=fill", bone("h=12 w=fill"), bone("h=10 w=140")))
    else if (kind === "card") row = node("col n=Card gap=10 w=fill", `rect h=120 w=fill r=l fill=$surface2`, bone("h=12 w=fill"), bone("h=10 w=160"))
    else if (kind === "text") row = node("col n=Lines gap=8 w=fill", bone("h=12 w=fill"), bone("h=12 w=fill"), bone("h=12 w=200"))
    else return bad("kind", kind, { list: 1, card: 1, text: 1 })
    return { scene: node(`col n=Skeleton gap=${kind === "text" ? 20 : 16} w=fill pad=${a.get("pad") ?? "0,16"}`, ...Array.from({ length: rows }, () => row)) }
  },
}

// ---- the screen ----
const OVERLAY_NAMES = new Set(["sheet", "dialog", "fab", "toast"])
export const MACRO_OVERLAYS: ReadonlySet<string> = OVERLAY_NAMES
const screen: Macro = {
  reads: ["_", "title", "sub", "back", "actions", "tabs", "items", "active", "labels", "fab", "badge", "status", "pad", "gap"],
  build(a) {
    const title = a.get("_") ?? a.get("title")
    const tabs = a.get("tabs") ?? a.get("items")
    const pass = (keys: string[]): string => keys.filter((k) => a.get(k) !== undefined).map((k) => `${k}=${q(a.get(k)!)}`).join(" ")
    const bar = tabs ? `comp TabBar items=${q(tabs)} ${pass(["active", "labels"])}` : ""
    const fabIcon = a.get("fab")
    return {
      scene: node(
        "col n=Screen 390x844 fill=$bg clip",
        a.has("status") && node("row n=StatusBar w=fill h=44 ai=center jc=between pad=0,28", text("9:41", "t=label c=$fg", "auto=wh"), node("row n=Icons ai=center gap=6", icon("signal", 16, "$fg"), icon("wifi", 16, "$fg"), icon("battery", 20, "$fg"))),
        title && `comp AppBar ${q(title)}${a.has("back") ? " back" : ""} ${pass(["sub", "actions"])}`,
        node(`col n=Body w=fill grow clip pad=${a.get("pad") ?? "0"} gap=${a.get("gap") ?? "0"}`, "@slot"),
        bar,
        fabIcon && `comp Fab icon=${fabIcon} ${pass(["badge"])}${tabs ? "" : " 318,748"}`,
        "@abs",
      ),
    }
  },
}

export const MACROS: Readonly<Record<string, Macro>> = {
  button, iconbutton: iconButton, input, search, chip, badge, avatar, divider, statusdot: statusDot,
  listrow: listRow, settingrow: { ...listRow, reads: [...listRow.reads], build: (a) => listRow.build(withDefault(a, "chev")) },
  sectionheader: sectionHeader, card, section, appbar: appBar, tabbar: tabBar, segmented, tabs, editor, sheet, dialog, fab, toast,
  bubble, toolstep: toolStep, composer, questioncard: questionCard, emptystate: emptyState, banner, skeleton, screen,
}

/** A SettingRow is a ListRow that shows its chevron unless it holds a switch. */
function withDefault(a: MacroArgs, flag: string): MacroArgs {
  if (a.has(flag) || a.has("switch") || a.get("switch") !== undefined) return a
  return { ...a, has: (k) => k === flag || a.has(k) }
}

/** Names of the kit macros as written (for hints and the catalog). */
export const MACRO_NAMES: readonly string[] = ["Button", "IconButton", "Input", "Search", "Chip", "Badge", "Avatar", "Divider", "StatusDot", "ListRow", "SettingRow", "SectionHeader", "Card", "Section", "AppBar", "TabBar", "Segmented", "Tabs", "Editor", "Sheet", "Dialog", "Fab", "Toast", "Bubble", "ToolStep", "Composer", "QuestionCard", "EmptyState", "Banner", "Skeleton", "Screen"]

export function makeArgs(kvs: ReadonlyArray<[string, string]>, flags: Set<string>, parent: SceneParent | null): MacroArgs {
  const kv = new Map<string, string>()
  for (const [k, v] of kvs) kv.set(k.toLowerCase(), v)
  const args: MacroArgs = {
    kv, flags, parent,
    get: (k) => { const v = kv.get(k); return v === undefined || v === "" ? undefined : v },
    has: (k) => flags.has(k) || (kv.has(k) && !["0", "no", "off", "false"].includes(kv.get(k)!.toLowerCase())),
    state: () => kv.get("state") ?? STATES.find((s) => flags.has(s)),
  }
  return args
}
