/**
 * The kit showcase: boards that show every component of the kit with its states, in the compact scene itself. The scenes are the
 * documentation (an agent can read one and copy a line), the visual test (render them in both themes and look) and the regression
 * test (every scene must expand without errors, `kit.test.ts`).
 * Pure TypeScript.
 */
import { expandScene, type ExpandCtx } from "../compact"
import type { Board, CanvasDocument } from "../model"
import { KIT_PAGE, makeCompHook } from "./index"

export interface ShowcaseScene { id: string; name: string; scene: string }

// i18n-ignore: showcase text, Russian like the kit defaults
export const KIT_SHOWCASE: readonly ShowcaseScene[] = [
  {
    id: "kit-controls", name: "Kit / Кнопки и поля", // i18n-ignore: showcase text
    scene: `frame #kit-controls Kit-controls 390x1280 col pad=16 gap=12 fill=$bg
  text "Кнопки" t=h
  comp Button "Выкатить сейчас" wide
  comp Button "После 22:00" kind=secondary wide
  row gap=8 ai=center
    comp Button "Отмена" kind=ghost
    comp Button "Удалить" kind=danger size=s
    comp Button "Ещё" kind=soft size=s icon=plus
  comp Button "Войти" wide icon=lock size=l
  text "Состояния кнопки" t=sub
  row gap=8 wrap
    comp Button "Нажата" pressed
    comp Button "Выключена" kind=secondary disabled
    comp Button "Грузится" loading
  text "Иконки-кнопки" t=h
  row gap=8
    comp IconButton icon=search
    comp IconButton icon=plus kind=soft
    comp IconButton icon=arrow-up kind=primary
    comp IconButton icon=trash kind=danger
  text "Поля" t=h
  comp Input label="Почта" placeholder="name@example.com" icon=mail
  comp Input label="Пароль" value="••••••••" focus trail=eye
  comp Input label="Код" value="12" error="Нужно шесть цифр"
  comp Input label="Имя" value="Аяр" disabled
  comp Search "Найти чат"
  text "Метки" t=h
  row gap=8 wrap
    comp Chip "Все" on count=12
    comp Chip "Ждут ответа" count=2
    comp Chip "В работе" icon=loader
    comp Chip "Архив" disabled
  row gap=8 ai=center
    comp Badge "2"
    comp Badge "Готово" kind=success
    comp Badge "Лимит" kind=warning
    comp Badge "Ошибка" kind=danger
    comp Badge "Тихо" kind=muted
  row gap=12 ai=center
    comp Avatar "Аяр Сагитов"
    comp Avatar "Claude" kind=accent dot=ok
    comp Avatar "K" kind=muted size=32
    comp StatusDot "Работает" kind=run
    comp StatusDot "Ждёт" kind=warn`,
  },
  {
    id: "kit-lists", name: "Kit / Списки", // i18n-ignore: showcase text
    scene: `frame #kit-lists Kit-lists 390x1400 col fill=$bg
  comp SectionHeader "Ждут вас" count=2 action="Все"
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=2 line
  comp ListRow "Макеты мобильного клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp ListRow "Экспорт CSV" sub="Готово, файл лежит в Файлах" avatar="Claude" selected line
  comp ListRow "Разбор логов деплоя" sub="Нужно решение" icon=alert chev pressed
  comp ListRow "Архив" icon=archive disabled chev
  comp SectionHeader "Настройки"
  comp SettingRow "Уведомления" icon=bell switch line
  comp SettingRow "Тихие часы" icon=moon switch=off line
  comp SettingRow "Модель" value="Sonnet" icon=brain line
  comp SettingRow "Язык" value="Русский" line
  frame col pad=16 gap=12 w=fill
    comp Segmented items="Задачи,Чаты,Файлы" active=0
    comp Card kind=outline
      text "Карточка с рамкой" t=h
      text "Три вида: outline, flat, raised." t=sub
    comp Card kind=flat
      text "Плоская" t=h
    comp Card kind=raised
      text "Приподнятая" t=h
    comp ListRow "Строка-карточка" sub="kind=card" icon=folder kind=card chev
    comp Banner "Нет соединения, показаны сохранённые чаты" kind=offline action="Повторить"
    comp Banner "Лимит Claude закончился, ответит Kimi" kind=warn
    comp Banner "Не удалось отправить" kind=error action="Ещё раз"
    comp Banner "Новая версия готова" kind=info
    comp Divider inset`,
  },
  {
    id: "kit-chat", name: "Kit / Чат", // i18n-ignore: showcase text
    scene: `frame #kit-chat Kit-chat 390x900 col fill=$bg
  comp AppBar "Склад · миграция" back sub="Claude Sonnet · работает" actions=more
  col w=fill grow pad=12,16 gap=12
    comp Bubble "Добавь миграцию: колонка остаток в таблицу товаров" from=me time="12:31"
    comp ToolStep "Читает схему" sub="drizzle/0071.sql" state=done
    comp ToolStep "Пишет миграцию" sub="drizzle/0072.sql" state=run
    comp ToolStep "Тесты упали" sub="3 из 14" state=error
    comp Bubble "Колонку добавил, миграция 0072 готова. Тесты пишу сейчас." from=agent time="12:38"
    comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude" time="12:40" options="Сейчас|После 22:00|Не катить"
  col w=fill pad=8,12,12,12
    comp Composer "Сообщение" model="Claude Sonnet"`,
  },
  {
    id: "kit-screen", name: "Kit / Экран Screen", // i18n-ignore: showcase text
    scene: `comp Screen "Чаты" tabs="home:Главная,message:Чаты:3,star:Пространства,calendar:План" active=1 fab=plus actions=search status
  frame col pad=12,16 w=fill
    comp Segmented items="Все,Ждут,В работе" active=0
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=2 line
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp ListRow "Экспорт CSV" sub="Готово" icon=file-text meta="Вчера" line`,
  },
  {
    id: "kit-sheet", name: "Kit / Шторка и диалог", // i18n-ignore: showcase text
    scene: `comp Screen "Модель" back tabs="home:Главная,message:Чаты,star:Пространства" active=0
  comp SectionHeader "Выберите модель"
  comp ListRow "Claude Sonnet" sub="Быстрый ответ" icon=sparkles chev line
  comp ListRow "Kimi" sub="Рисует экраны" icon=bot chev line
  comp Sheet "Контекст чата"
    comp ListRow "Закрепить" icon=bookmark
    comp ListRow "Переименовать" icon=pencil
    comp ListRow "Удалить" icon=trash`,
  },
  {
    id: "kit-states", name: "Kit / Пусто, загрузка, ошибка", // i18n-ignore: showcase text
    scene: `frame #kit-states Kit-states 390x900 col fill=$bg gap=8
  comp EmptyState "Чатов пока нет" icon=message text="Начните разговор с агентом, он появится здесь" action="Новый чат"
  comp Skeleton rows=3
  comp Skeleton kind=card rows=1
  frame col pad=16 gap=12 w=fill
    comp Banner "Нет соединения" kind=offline
    comp Toast "Чат закреплён" icon=check`,
  },
  {
    id: "kit-ex-home", name: "Образец / Список (главная)", // i18n-ignore: showcase text
    scene: `comp Screen "Гора" tabs="home:Главная,message:Чаты,star:Пространства,image:Файлы,calendar:План" active=0 actions=search fab=bot
  comp SectionHeader "Ждут вас" count=1
  col pad=0,16
    comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude · Склад" time="12:40" options="Сейчас|После 22:00"
  comp SectionHeader "Сейчас работают" count=2
  comp ListRow "Склад · миграция «остаток»" sub="Claude Sonnet · ждёт вашего ответа" icon=wrench meta="4 мин" line
  comp ListRow "Макеты мобильного клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp SectionHeader "На сегодня"
  comp ListRow "Созвон по релизу" sub="14:00" icon=calendar line
  comp ListRow "Окно выкатки Склада" sub="22:00" icon=clock line`,
  },
  {
    id: "kit-ex-chat", name: "Образец / Деталь с действиями (чат)", // i18n-ignore: showcase text
    scene: `comp Screen "Склад · миграция" back sub="Claude Sonnet · ждёт ответа" actions=more pad=12,16 gap=12
  comp Bubble "Добавь миграцию: колонка «остаток» в таблицу товаров, с нулём по умолчанию" from=me time="12:31"
  comp ToolStep "Прочитал schema.ts" sub="drizzle/0071.sql" state=done
  comp Bubble "Колонку добавил, миграция 0072 готова. Тесты пишу сейчас." time="12:38"
  comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude" options="Сейчас|После 22:00"
  frame n=Spacer w=fill grow
  comp Composer "Сообщение" model="Claude Sonnet"`,
  },
  {
    id: "kit-ex-form", name: "Образец / Форма (подключение)", // i18n-ignore: showcase text
    scene: `comp Screen "Подключение" back pad=16 gap=16
  text "Введите адрес сервера Горы и ключ доступа" t=sub
  comp Input label="Адрес" value="gora.example.com" icon=globe
  comp Input label="Ключ доступа" placeholder="Вставьте ключ" icon=key error="Ключ не подошёл"
  comp Banner "Нет соединения с сервером" kind=offline action="Повторить"
  frame n=Spacer w=fill grow
  comp Button "Подключиться" wide size=l`,
  },
  {
    id: "kit-dialog", name: "Kit / Диалог", // i18n-ignore: showcase text
    scene: `comp Screen "Чаты" tabs="home:Главная,message:Чаты,star:Пространства" active=1
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" line
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp Dialog "Удалить чат?" text="Это действие нельзя отменить." actions="Отмена|Удалить"`,
  },
]

const ctxFor = (used: Set<string>): ExpandCtx => {
  let n = 0
  return {
    newId: (p) => { let id: string; do { id = `${p}${++n}` } while (used.has(id)); used.add(id); return id },
    claimId: (id) => { used.add(id); return id },
    comp: makeCompHook({ find: () => null }),
  }
}

/** The showcase boards as boards of a document (page `kit`, one below the other). Throws when a scene does not expand cleanly. */
export function kitShowcaseBoards(): Board[] {
  const used = new Set<string>()
  return KIT_SHOWCASE.map((s, i) => {
    const r = expandScene(s.scene, ctxFor(used))
    if (r.errors.length) throw new Error(`kit showcase ${s.id}: ${r.errors.map((e) => `line ${e.line}: ${e.message}`).join("; ")}`)
    const root = r.nodes[0]!
    const nodes = r.nodes.map((n) => (n === root ? ({ ...n, id: s.id, name: s.name } as typeof n) : n.p === root.id ? ({ ...n, p: s.id } as typeof n) : n))
    return { header: { id: s.id, name: s.name, page: KIT_PAGE.id, x: i * 450, y: 0 }, nodes }
  })
}

/** Adds the showcase to a document (page `kit`); returns the board ids added. */
export function addKitShowcase(doc: CanvasDocument): string[] {
  const boards = kitShowcaseBoards().filter((b) => !doc.boards.some((x) => x.header.id === b.header.id))
  if (!doc.index.pages.some((p) => p.id === KIT_PAGE.id)) doc.index.pages.push({ ...KIT_PAGE })
  doc.boards.push(...boards)
  return boards.map((b) => b.header.id)
}
