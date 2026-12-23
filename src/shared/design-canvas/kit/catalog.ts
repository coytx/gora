/**
 * `canvas get format:kit`: the catalog of the kit for the agent, on request, so the tool description does not carry it: every component with
 * its keys and states, the size words, the colour tokens and the icons by group. Pure TypeScript.
 */
import { CANVAS_ICON_NAMES } from "../canvas-icons"
import { RADIUS, SHADOWS, SPACE, TEXT_STYLES } from "../scales"
import { DEFAULT_TOKEN_KEYS } from "../tokens"
import { MACRO_NAMES } from "./macros"

// i18n-ignore: agent-facing text, examples in the owner's language
export const KIT_USAGE: Readonly<Record<string, string>> = {
  Button: 'comp Button "Войти" kind=primary|secondary|ghost|danger|soft size=s|m|l icon=<name> wide  state: disabled loading pressed', // i18n-ignore
  IconButton: "comp IconButton icon=search kind=ghost|soft|primary|danger size=44  state: disabled pressed",
  Input: 'comp Input label="Почта" placeholder=".." value=".." icon=mail trail=eye hint=".." error=".."  state: focus disabled error', // i18n-ignore
  Search: 'comp Search "Найти чат" value=.. focus', // i18n-ignore
  Chip: 'comp Chip "Все" on icon=<name> count=12  state: disabled', // i18n-ignore
  Badge: 'comp Badge "2" kind=accent|success|warning|danger|muted',
  Avatar: 'comp Avatar "Аяр Сагитов" size=40 kind=soft|accent|muted dot=ok|warn|err|idle', // i18n-ignore
  Divider: "comp Divider inset",
  StatusDot: 'comp StatusDot "Работает" kind=ok|warn|err|idle|run', // i18n-ignore
  ListRow: 'comp ListRow "Склад" sub=".." meta="12:40" badge=2 icon=<name>|avatar="Claude" chev switch|switch=off kind=plain|card line  state: selected pressed disabled (an edge-to-edge row; line = a hairline under it)', // i18n-ignore
  SettingRow: 'comp SettingRow "Модель" value="Sonnet" icon=brain switch  (a ListRow with a chevron unless it has a switch)', // i18n-ignore
  SectionHeader: 'comp SectionHeader "Ждут вас" count=2 action="Все"', // i18n-ignore
  Card: "comp Card kind=outline|flat|raised  (children go inside)",
  Section: 'comp Section "Заголовок"  (children go inside)', // i18n-ignore
  AppBar: 'comp AppBar "Чаты" back sub=".." actions=search,plus', // i18n-ignore
  TabBar: 'comp TabBar items=home:Главная,message:Чаты:3,star:Пространства active=1 labels=all|active|none  (item = icon:label[:badge])', // i18n-ignore
  Segmented: 'comp Segmented items="Все,Ждут,В работе" active=0 hug  (2-4 modes of one list; hug = as wide as its words, for the web)', // i18n-ignore
  Tabs: 'comp Tabs items="Обзор,Новости:12,Рынки" active=0  (sections of a page: words on a hairline, the current one underlined)', // i18n-ignore
  Editor: 'comp Editor "Ваш ответ" who="Илья Ким" action="Ответить" tools=image,link,paperclip,at-sign value=".." image=<path> link="Заголовок|site.ru" files="Смета.pdf,Фото.png" count="120 / 500"  state: focus error=".."  (where people post: reply, comment, post, ticket)', // i18n-ignore
  Sheet: 'comp Sheet "Контекст чата"  (a bottom sheet over the screen: put it last; rows go inside)', // i18n-ignore
  Dialog: 'comp Dialog "Удалить?" text=".." actions="Отмена|Удалить"  (an overlay: put it last)', // i18n-ignore
  Fab: "comp Fab icon=plus badge=2  (absolute, bottom right above the TabBar)",
  Toast: 'comp Toast "Чат закреплён" icon=check', // i18n-ignore
  Bubble: 'comp Bubble "text" from=me|agent time="12:31"',
  ToolStep: 'comp ToolStep "Читает схему" sub="drizzle/0071.sql" state=run|done|error', // i18n-ignore
  Composer: 'comp Composer "Сообщение" model="Claude Sonnet" attach=0', // i18n-ignore
  QuestionCard: 'comp QuestionCard "Вопрос?" who="Claude" time="12:40" options="Сейчас|Позже"  (the first option is the main button)', // i18n-ignore
  EmptyState: 'comp EmptyState "Пока пусто" icon=inbox text=".." action="Создать"', // i18n-ignore
  Banner: 'comp Banner "text" kind=info|warn|error|offline action=".."',
  Skeleton: "comp Skeleton rows=4 kind=list|card|text",
  Screen: 'comp Screen "Чаты" back sub=".." actions=search tabs=home:Главная,message:Чаты active=1 fab=plus status pad=0,16 gap=12  (390x844: bar, scrolling body with your lines, tab bar, fab; put a Sheet or Dialog last)', // i18n-ignore
}

export interface KitCatalog {
  usage: string
  components: Record<string, string>
  words: { space: string; radius: string; shadow: string; text: string }
  colors: string
  icons: string
  note: string
}

const iconGroups = (): string => {
  const names = CANVAS_ICON_NAMES
  return `${names.length} names: ${names.join(" ")}`
}

export function kitCatalog(): KitCatalog {
  return {
    usage: 'One line is one element: comp <Name> "main text" key=value flag ...; states are keys or flags (disabled, selected, state=loading); keys of the node (w=fill, fill=, go=, #id, n=) still work on the line. set {id, props:"label=.. icon=.."} changes the call.',
    components: Object.fromEntries(MACRO_NAMES.map((n) => [n, KIT_USAGE[n] ?? n])),
    words: {
      space: `pad= gap= : ${Object.entries(SPACE).map(([k, v]) => `${k}=${v}`).join(" ")} (or numbers; pad=m,l)`,
      radius: `r= : ${Object.entries(RADIUS).map(([k, v]) => `${k}=${v}`).join(" ")}`,
      shadow: `shadow= : ${Object.keys(SHADOWS).join(" ")}`,
      text: `t= : ${Object.entries(TEXT_STYLES).map(([k, v]) => `${k}=${v.size}/${v.weight}${v.color ? ` ${v.color}` : ""}`).join(" ")} (in the brand's fonts when it has them: display from 24 px up, body below; mega hero h1 are for pages that sell or tell; c= after t= changes the colour)`,
    },
    colors: DEFAULT_TOKEN_KEYS.map((k) => `$${k}`).join(" "),
    icons: iconGroups(),
    note: "Fill with opacity: fill=$danger/0.12. Icons: icon=<name> on a frame, stroke= is its colour; the stroke thins by itself on small icons.",
  }
}
