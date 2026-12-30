//! The texts of the plan, the showcase scenes and the usage lines of the kit. Generated from the TypeScript source.

pub const PLAN_TEMPLATE: &str = r#"plan {plan:{kind:"page|tool", sizes:["phone","web"], promise:"one line a stranger understands in 5 seconds", people:[{who, from:"where they come from", question:"what they came to find out", fear:"what stops them", back:"what brings them back tomorrow"}], places:["at most 5 places of the navigation"], screens:[{screen:"screen:web/home", name:"how its boards are called", seconds5:"what is understood on the first screen without scrolling", action:"the one step", blocks:[{name, why:"which question, wish or fear of which person it serves"}], cut:["what was left out, and where it lives now"]}]}}"#;

/// `(component, how to call it)`.
pub const KIT_USAGE: [(&str, &str); 31] = [
    (r#"Button"#, r#"comp Button "Войти" kind=primary|secondary|ghost|danger|soft size=s|m|l icon=<name> wide  state: disabled loading pressed"#),
    (r#"IconButton"#, r#"comp IconButton icon=search kind=ghost|soft|primary|danger size=44  state: disabled pressed"#),
    (r#"Input"#, r#"comp Input label="Почта" placeholder=".." value=".." icon=mail trail=eye hint=".." error=".."  state: focus disabled error"#),
    (r#"Search"#, r#"comp Search "Найти чат" value=.. focus"#),
    (r#"Chip"#, r#"comp Chip "Все" on icon=<name> count=12  state: disabled"#),
    (r#"Badge"#, r#"comp Badge "2" kind=accent|success|warning|danger|muted"#),
    (r#"Avatar"#, r#"comp Avatar "Аяр Сагитов" size=40 kind=soft|accent|muted dot=ok|warn|err|idle"#),
    (r#"Divider"#, r#"comp Divider inset"#),
    (r#"StatusDot"#, r#"comp StatusDot "Работает" kind=ok|warn|err|idle|run"#),
    (r#"ListRow"#, r#"comp ListRow "Склад" sub=".." meta="12:40" badge=2 icon=<name>|avatar="Claude" chev switch|switch=off kind=plain|card line  state: selected pressed disabled (an edge-to-edge row; line = a hairline under it)"#),
    (r#"SettingRow"#, r#"comp SettingRow "Модель" value="Sonnet" icon=brain switch  (a ListRow with a chevron unless it has a switch)"#),
    (r#"SectionHeader"#, r#"comp SectionHeader "Ждут вас" count=2 action="Все""#),
    (r#"Card"#, r#"comp Card kind=outline|flat|raised  (children go inside)"#),
    (r#"Section"#, r#"comp Section "Заголовок"  (children go inside)"#),
    (r#"AppBar"#, r#"comp AppBar "Чаты" back sub=".." actions=search,plus"#),
    (r#"TabBar"#, r#"comp TabBar items=home:Главная,message:Чаты:3,star:Пространства active=1 labels=all|active|none  (item = icon:label[:badge])"#),
    (r#"Segmented"#, r#"comp Segmented items="Все,Ждут,В работе" active=0 hug  (2-4 modes of one list; hug = as wide as its words, for the web)"#),
    (r#"Tabs"#, r#"comp Tabs items="Обзор,Новости:12,Рынки" active=0  (sections of a page: words on a hairline, the current one underlined)"#),
    (r#"Editor"#, r#"comp Editor "Ваш ответ" who="Илья Ким" action="Ответить" tools=image,link,paperclip,at-sign value=".." image=<path> link="Заголовок|site.ru" files="Смета.pdf,Фото.png" count="120 / 500"  state: focus error=".."  (where people post: reply, comment, post, ticket)"#),
    (r#"Sheet"#, r#"comp Sheet "Контекст чата"  (a bottom sheet over the screen: put it last; rows go inside)"#),
    (r#"Dialog"#, r#"comp Dialog "Удалить?" text=".." actions="Отмена|Удалить"  (an overlay: put it last)"#),
    (r#"Fab"#, r#"comp Fab icon=plus badge=2  (absolute, bottom right above the TabBar)"#),
    (r#"Toast"#, r#"comp Toast "Чат закреплён" icon=check"#),
    (r#"Bubble"#, r#"comp Bubble "text" from=me|agent time="12:31""#),
    (r#"ToolStep"#, r#"comp ToolStep "Читает схему" sub="drizzle/0071.sql" state=run|done|error"#),
    (r#"Composer"#, r#"comp Composer "Сообщение" model="Claude Sonnet" attach=0"#),
    (r#"QuestionCard"#, r#"comp QuestionCard "Вопрос?" who="Claude" time="12:40" options="Сейчас|Позже"  (the first option is the main button)"#),
    (r#"EmptyState"#, r#"comp EmptyState "Пока пусто" icon=inbox text=".." action="Создать""#),
    (r#"Banner"#, r#"comp Banner "text" kind=info|warn|error|offline action="..""#),
    (r#"Skeleton"#, r#"comp Skeleton rows=4 kind=list|card|text"#),
    (r#"Screen"#, r#"comp Screen "Чаты" back sub=".." actions=search tabs=home:Главная,message:Чаты active=1 fab=plus status pad=0,16 gap=12  (390x844: bar, scrolling body with your lines, tab bar, fab; put a Sheet or Dialog last)"#),
];

/// `(board id, board name, scene)`.
pub const KIT_SHOWCASE: [(&str, &str, &str); 10] = [
    (r#"kit-controls"#, r#"Kit / Кнопки и поля"#, r#"frame #kit-controls Kit-controls 390x1280 col pad=16 gap=12 fill=$bg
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
    comp StatusDot "Ждёт" kind=warn"#),
    (r#"kit-lists"#, r#"Kit / Списки"#, r#"frame #kit-lists Kit-lists 390x1400 col fill=$bg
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
    comp Divider inset"#),
    (r#"kit-chat"#, r#"Kit / Чат"#, r#"frame #kit-chat Kit-chat 390x900 col fill=$bg
  comp AppBar "Склад · миграция" back sub="Claude Sonnet · работает" actions=more
  col w=fill grow pad=12,16 gap=12
    comp Bubble "Добавь миграцию: колонка остаток в таблицу товаров" from=me time="12:31"
    comp ToolStep "Читает схему" sub="drizzle/0071.sql" state=done
    comp ToolStep "Пишет миграцию" sub="drizzle/0072.sql" state=run
    comp ToolStep "Тесты упали" sub="3 из 14" state=error
    comp Bubble "Колонку добавил, миграция 0072 готова. Тесты пишу сейчас." from=agent time="12:38"
    comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude" time="12:40" options="Сейчас|После 22:00|Не катить"
  col w=fill pad=8,12,12,12
    comp Composer "Сообщение" model="Claude Sonnet""#),
    (r#"kit-screen"#, r#"Kit / Экран Screen"#, r#"comp Screen "Чаты" tabs="home:Главная,message:Чаты:3,star:Пространства,calendar:План" active=1 fab=plus actions=search status
  frame col pad=12,16 w=fill
    comp Segmented items="Все,Ждут,В работе" active=0
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=2 line
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp ListRow "Экспорт CSV" sub="Готово" icon=file-text meta="Вчера" line"#),
    (r#"kit-sheet"#, r#"Kit / Шторка и диалог"#, r#"comp Screen "Модель" back tabs="home:Главная,message:Чаты,star:Пространства" active=0
  comp SectionHeader "Выберите модель"
  comp ListRow "Claude Sonnet" sub="Быстрый ответ" icon=sparkles chev line
  comp ListRow "Kimi" sub="Рисует экраны" icon=bot chev line
  comp Sheet "Контекст чата"
    comp ListRow "Закрепить" icon=bookmark
    comp ListRow "Переименовать" icon=pencil
    comp ListRow "Удалить" icon=trash"#),
    (r#"kit-states"#, r#"Kit / Пусто, загрузка, ошибка"#, r#"frame #kit-states Kit-states 390x900 col fill=$bg gap=8
  comp EmptyState "Чатов пока нет" icon=message text="Начните разговор с агентом, он появится здесь" action="Новый чат"
  comp Skeleton rows=3
  comp Skeleton kind=card rows=1
  frame col pad=16 gap=12 w=fill
    comp Banner "Нет соединения" kind=offline
    comp Toast "Чат закреплён" icon=check"#),
    (r#"kit-ex-home"#, r#"Образец / Список (главная)"#, r#"comp Screen "Гора" tabs="home:Главная,message:Чаты,star:Пространства,image:Файлы,calendar:План" active=0 actions=search fab=bot
  comp SectionHeader "Ждут вас" count=1
  col pad=0,16
    comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude · Склад" time="12:40" options="Сейчас|После 22:00"
  comp SectionHeader "Сейчас работают" count=2
  comp ListRow "Склад · миграция «остаток»" sub="Claude Sonnet · ждёт вашего ответа" icon=wrench meta="4 мин" line
  comp ListRow "Макеты мобильного клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp SectionHeader "На сегодня"
  comp ListRow "Созвон по релизу" sub="14:00" icon=calendar line
  comp ListRow "Окно выкатки Склада" sub="22:00" icon=clock line"#),
    (r#"kit-ex-chat"#, r#"Образец / Деталь с действиями (чат)"#, r#"comp Screen "Склад · миграция" back sub="Claude Sonnet · ждёт ответа" actions=more pad=12,16 gap=12
  comp Bubble "Добавь миграцию: колонка «остаток» в таблицу товаров, с нулём по умолчанию" from=me time="12:31"
  comp ToolStep "Прочитал schema.ts" sub="drizzle/0071.sql" state=done
  comp Bubble "Колонку добавил, миграция 0072 готова. Тесты пишу сейчас." time="12:38"
  comp QuestionCard "Выкатить миграцию на прод сейчас или после 22:00?" who="Claude" options="Сейчас|После 22:00"
  frame n=Spacer w=fill grow
  comp Composer "Сообщение" model="Claude Sonnet""#),
    (r#"kit-ex-form"#, r#"Образец / Форма (подключение)"#, r#"comp Screen "Подключение" back pad=16 gap=16
  text "Введите адрес сервера Горы и ключ доступа" t=sub
  comp Input label="Адрес" value="gora.example.com" icon=globe
  comp Input label="Ключ доступа" placeholder="Вставьте ключ" icon=key error="Ключ не подошёл"
  comp Banner "Нет соединения с сервером" kind=offline action="Повторить"
  frame n=Spacer w=fill grow
  comp Button "Подключиться" wide size=l"#),
    (r#"kit-dialog"#, r#"Kit / Диалог"#, r#"comp Screen "Чаты" tabs="home:Главная,message:Чаты,star:Пространства" active=1
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" line
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line
  comp Dialog "Удалить чат?" text="Это действие нельзя отменить." actions="Отмена|Удалить""#),
];
