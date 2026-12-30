//! The texts of the canvas skill, as the agent reads them. Generated from `skill.ts`.

pub const CANVAS_SKILL_ID: &str = r#"canvas-design"#;

pub const CANVAS_PROCESS: [&str; 7] = [
    r#"Users, jobs, and what makes them stay. Be the customer before the designer: which 2-4 kinds of people really come, from where and with what question in their head, what they understand in 5 seconds, what they fear or do not believe, what they do first, what brings them back tomorrow. Write the promise in their words, one line. Look at how the best two or three products of this kind win their people. Store it: plan {plan:{..}}; a new screen is refused without it, and the critic judges the pictures as these people. A plan that fits any product is not a plan."#,
    r#"Information architecture: take away. At most 5 places in the navigation, named by what a person comes to do, not by what the code has; everything else lives inside them, behind one «more» or in the search. Per screen: what is seen without scrolling, the ONE action, at most 9 blocks, each with its why (whose question, wish or fear it serves); a block without a why is cut, and the plan says where it went. One lead that is far larger than the rest, the others follow by weight. For the phone decide anew: what is first, what folds, what goes. The map of transitions (go=screen:app/slug), one realistic data set for all boards."#,
    r#"ONE key screen, the one the app lives on, in both sizes at once: 1200-1440 and 390, the same screen= key, the phone rethought for one hand. Its elements are born in the UI kit first (see the UI kit rule). Before that the section map, a line per section of the product: what a person comes here for, what they do, which controls it needs for that (search, filters, sort, period, follow, compare), where it leads. Take it from the code, the plan and the site the owner names (open its sections one by one, not just the home page); show the owner the map when a section's job is unclear. Two sections with the same job or the same layout of cards mean the map is wrong. Then the content model of this screen, a line per block: what real data comes here and in which FORMS (text, picture, video, link with a preview, file, poll, quote, code, a long one, an empty one), who may do what with one item (answer, react, share, edit, report, delete), what changes while it is used (typing, attaching, sending, new, unread, sorted). Draw the block so that all of it has a place. Nothing else yet."#,
    r#"shot it and LOOK at the picture, first as the customer: 5 seconds on the first screen, what is it, what is in it for me, what do I press, do I want more? Then as an art director: one lead, straight left edge, even rhythm, one accent, no empty half, same things look the same. If it is boring or crowded, do not polish: cut blocks, make the lead larger, change the picture or the composition, and draw it again. Then critic, fix, shot again. Only a screen you would show as the work of a good studio goes on."#,
    r#"The remaining screens in both sizes, from the same UI kit: a new element goes to the kit first. Wire go= links. A redraw replaces the old board (delete it in the same batch), no v2, v3, v4 side by side."#,
    r#"States of every list and form: empty, loading, error, offline (and a long text). EmptyState, Skeleton, Banner kind=offline|error, Input error=.. as boards or variants."#,
    r#"Finish: check has 0 errors (warnings fixed or reasoned), shot in both themes, critic on every screen; fix every blocker and major; then set {board, status:review}: the owner sees only what passed."#,
];

pub const CANVAS_CRAFT_RULES: [&str; 17] = [
    r#"Colours only by name ($accent, $cover ...): they come from the brand, and the owner can change one there and see every board repainted. A colour you miss goes into the brand first (design set_brand, tokens), then by its name on the board; a raw #hex is only for the light and the scrim on a picture. What stands in two places or on two boards (header, side panel, card, reply, row) is a component: draw it once, make it one with the action component, place it with comp <its name>."#,
    r#"A block is a working thing, not its outline. A place to post has attachments, a link preview, mentions, a counter and its limits, not one line and a button (comp Editor). A list shows items of different kinds: one with a picture, one with a link, a long one, one with answers under it, your own with its menu; not five equal rows. An item has author, time, state, reactions and actions. A table has sorting, selection, totals; a chart has axes, period and a value under the pointer. For every block ask what the best product of this kind has there, and draw that."#,
    r#"The UI kit is where elements are born. Need a card, a button, a row, a field, a widget? 1) get lists the components there are: use one, or give it a variant, before making a twin. 2) None fits: draw {scene:"component #Card Карточка w=360 col .."}; it opens on the page UI-кит, with its states. 3) shot it: the second picture shows it beside the whole kit. Beautiful by itself? This brand and no other? The same radius, line, type and spacing as its neighbours? Fix it here, critic it. 4) Only then comp Карточка on the screens. The tool refuses hand-drawn elements and unseen components on a screen; plain layout frames, headings, pictures and poster scenes are drawn in place."#,
    r#"Less, larger. At most 7 tabs in a row, one row of filters over a list (the rest behind one button), a side menu of 5-10 lines. When everything is important nothing is: one block leads, two or three support it, the rest is a link."#,
    r#"Kit first: comp Screen/ListRow/Button/Input/Chip/Sheet/EmptyState..., not rects and hand-built rows. A raw frame is for layout only (row, col, gap, pad)."#,
    r#"Size words only: pad=m gap=s r=xl shadow=soft t=sub. No loose numbers (10, 14, 22) and no font= by hand; grid of 8 (4 for small gaps); screen margin 16, blocks 24 apart."#,
    r#"Type scale of 4 sizes: t=title, h, body, sub/cap; at most 3 weights; nothing under 13 (12 is the floor, only for badges)."#,
    r#"One primary action per screen (one accent button); the rest secondary, ghost or text. Accent colour marks the action and one state, never decoration; status is also an icon or a word."#,
    r#"A name is not a logo. A product, a project, a coin, a team, an app in the design gets a drawn mark: write an SVG file (paths, one idea from what the thing is: its letter cut in a new way, its object, its move; 1-3 colours, readable at 24 px, no <text>) into .gora/design/images/<name>.svg and place it with rect 40x40 fill=img:<path>/contain; a one-colour mark that follows the theme is vec 40x40 d="M.." fill=$fg. Real brands that exist keep their real logo from the project files; never fake one. Emblems, patterns, diagrams and small illustrations are drawn the same way. A letter in a coloured square is only for a person without a photo."#,
    r#"On a page for a mouse (900 px and wider) the kit takes its desktop sizes by itself (controls 32-40 px); do not blow them up. One size of control in one row, a Segmented as wide as its words."#,
    r#"On a phone touch targets are 44 px or more with room around; the main action in the thumb zone (bottom third), a FAB in the bottom right above the bar, never in the flow."#,
    r#"Navigation the same on every board: same bar, same place, same icons, one icon one meaning, an unknown icon gets a label."#,
    r#"Real content in the owner's language: names, numbers, times; never lorem, never an invented fact about the owner. The same data on all boards."#,
    r#"Contrast 4.5:1 for text; use $tokens for colour so both themes follow; look at both themes."#,
    r#"Sections of a page on the web are Tabs, two to four modes of one list a Segmented (hug on the web), filters are Chips: never a row of grey boxes."#,
    r#"Icons: one name, one meaning, from the Gora set (get {format:kit} lists them); an icon with an unfamiliar meaning gets a label; none fits: say so, do not substitute."#,
    r#"Lists are edge-to-edge rows (ListRow line) with 56-64 px height; cards only when rows are not enough."#,
];

pub const CANVAS_MOBILE_PATTERNS: [&str; 4] = [
    r#"Tab bar: 3-5 items, icon+label, the current one in accent; deeper screens (back in AppBar) hide it or keep it, but the same on all."#,
    r#"A sheet (comp Sheet) for choices and actions on top of a screen, a Dialog only for a destructive or blocking question. Pick lists are sheets, not new screens."#,
    r#"Forms: labels above fields, one column, wide buttons, the primary at the bottom, errors under the field in words."#,
    r#"Empty list: what belongs here and one action. Loading: Skeleton of the same shape. Offline: a Banner on top, saved data stays."#,
];

pub const CANVAS_SHEET_LOOKS: [&str; 7] = [
    r#"the left edge is straight and the margins equal (16)"#,
    r#"the rhythm of gaps is even: 8 inside a group, 24 between groups"#,
    r#"one accent per screen, one primary button"#,
    r#"the bottom bar sits at the bottom and does not move between boards"#,
    r#"no half-empty screen, no clipped or overlapping text"#,
    r#"the same element looks the same on every board"#,
    r#"dark theme: nothing lost, text readable"#,
];

pub const CANVAS_PAGE_RULES: [&str; 12] = [
    r#"It sells by answering, in the order the person asks: what is this and what do I get (promise, picture, one action on the first screen); is it true (living proof: real numbers, names, work, people); how does it feel inside (the product itself at work, large); what if (the fear from the plan, answered in words of the person); what do I do now (the same action again). Each block earns the next scroll. Words are short and concrete, about the person, never about how good we are."#,
    r#"Direction first, 4 lines in the chat: the ONE image the page is remembered by; the light (where from, warm or cold, what hour); the material (film grain, paper, glass, metal, skin, concrete ...); the voice of the type. All from this product's own world, nothing that would fit any site. Every later choice follows from these."#,
    r#"Pictures carry the page. Use the project's own photos first; else studio_models {kind:image}, then generate_image with saveTo .gora/design/images/<name>.png. Write the prompt like a shot list: subject and action, lens and angle, light, palette, texture, the empty side where the words go; the same last sentence of style in every prompt, and the first picture as inputPaths of the next so they are one shoot. No text or logos inside a picture. One hero 16:9 or wider, then covers. Put it with fill=img:<path>/cover. A grey or one-colour box with a word on it is not a cover."#,
    r#"The first screen is a poster: the picture bleeds to all four edges (abs 0,0, full width, 640-900 high), the words stand IN it, on its quiet side. A scrim makes them readable and grows the page out of the picture: a rect over it with fill=lin(180,$bg/0,$bg) and one more at the side of the words. One action."#,
    r#"Depth: at least three planes. Behind: the picture, soft (blur=) or dark. Middle: the giant word (t=mega, or font=/800/160-280) partly behind the subject. In front: the subject cut out (a PNG with a transparent background) or a cropped, blurred object at the edge, and a glass plate (fill=#ffffff14 bblur=24 stroke=#ffffff26/1/in). Planes overlap and run off the frame."#,
    r#"Light, not decoration: a gradient is a lamp. One source: ellipse abs, fill=rad(<colour of the picture>,<same>/0), blur=80-160, blend=screen (dark) or multiply (light), behind the subject. Tint pictures into one palette with a rect in the page colour, blend=color or soft-light. Grain over everything: rect abs full size fill=img:gora:grain/tile blend=overlay op=.12. No purple-to-blue sky, no glow on every card. On a picture that is dark in both themes write the colours of text and tabs yourself: theme tokens turn dark there in the light theme."#,
    r#"Scale has nerve: the largest type is 6-12 times the body, set tight (ls negative, lh about 0.9-1.0), 1-6 words, cropped by the edge when that is stronger; beside it something tiny and exact (a time, a place, a number, a caption in mono 12-13). The middle sizes stay quiet."#,
    r#"Rhythm: no two neighbouring sections have the same layout. Alternate full-bleed picture, dense information, one line in a lot of air, an asymmetric pair (7+5, 8+4 columns), a horizontal strip that runs off the right edge. Not one row of three equal cards after another; at least once the grid is broken on purpose."#,
    r#"A dense front page (news, markets, a shop) keeps its density: one lead story with a big picture and its headline on it, two or three of the next size, then compact lists with small pictures; labels, times and prices are live and aligned."#,
    r#"Motion is drawn as frames: 3-5 boards of the same scene (arrive, turn, reveal, rest), the same nodes moved, scaled or relit, joined by go=screen:.. anim=dissolve ms=900 ease=inout; under each a one-line note on what moves, how long, with what easing."#,
    r#"The brand serves the page. If the brand forbids pictures, gradients or depth and the owner asked for rich, change the brand (set_brand) and say so; do not hide behind it. Read type from the brand fonts: a display face with character, not the default sans."#,
    r#"Judge the picture like an art director: would somebody stop scrolling? Cover the logo: does it still belong to this product only? If the honest answer is no, change the picture, the scale or the light, not the paddings."#,
];

pub const CANVAS_SKILL_EXAMPLE: &str = r#"comp Screen "Чаты" tabs="home:Главная,message:Чаты:3,star:Пространства,calendar:План" active=1 fab=plus actions=search status
  frame col pad=12,16 w=fill
    comp Segmented items="Все,Ждут,В работе" active=0
  comp SectionHeader "Ждут вас" count=1
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=1 line go=screen:app/chat
  comp SectionHeader "Сегодня"
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line go=screen:app/chat
  comp ListRow "Экспорт CSV" sub="Готово, файл в Файлах" icon=file-text meta="Вчера" line go=screen:app/chat"#;

pub const CANVAS_KIND: &str = r#"A TOOL (people do a job in it every day: lists, forms, settings, chats, dashboards): the process and the craft rules below as they are, calm and exact.
A PAGE THAT SELLS OR TELLS (a landing, the front page of a media or a shop, a product, a game, an event, a portfolio; or the owner asks for beautiful, modern, bold, cinematic): the page rules lead, and where they differ from the craft rules (the kit, four sizes, one accent, bleeding off the edge) they win. The working parts of such a page (forms, tables, menus) still follow the craft rules."#;

pub const CANVAS_PAGE_EXAMPLE: &str = r#"frame #poster "Первый экран" 1200x860 fill=$bg
  rect n=Hero abs 0,0 1200x860 fill=img:.gora/design/images/hero.png/cover
  ellipse n=Light abs 640,-160 760x760 fill=rad(#ffb36b,#ffb36b/0) blur=120 blend=screen op=.7
  text n=Word abs -14,470 1240x230 "ВЫСОТА" font=/800/260/230 ls=-12 c=#ffffff lines=1
  rect n=Subject abs 560,90 560x770 fill=img:.gora/design/images/climber-cutout.png/contain
  rect n=Scrim abs 0,430 1200x430 fill=lin(180,$bg/0,$bg)
  rect n=Grain abs 0,0 1200x860 fill=img:gora:grain/tile blend=overlay op=.12
  col abs 48,690 430x120 gap=l
    text "Семь дней выше облаков" t=display c=#ffffff
    row gap=m ai=center
      comp Button "Выбрать маршрут" go=screen:web/routes
      text "42.65° N · 06:14" font=/500/13 c=#ffffffb3"#;

pub const CANVAS_SKILL: &str = r#"# Skill canvas-design: screens on the canvas
## First decide what you draw
A TOOL (people do a job in it every day: lists, forms, settings, chats, dashboards): the process and the craft rules below as they are, calm and exact.
A PAGE THAT SELLS OR TELLS (a landing, the front page of a media or a shop, a product, a game, an event, a portfolio; or the owner asks for beautiful, modern, bold, cinematic): the page rules lead, and where they differ from the craft rules (the kit, four sizes, one accent, bleeding off the edge) they win. The working parts of such a page (forms, tables, menus) still follow the craft rules.
Do the steps in this order; a later step before the earlier one is the usual cause of ugly boards.
## Process
1. Users, jobs, and what makes them stay. Be the customer before the designer: which 2-4 kinds of people really come, from where and with what question in their head, what they understand in 5 seconds, what they fear or do not believe, what they do first, what brings them back tomorrow. Write the promise in their words, one line. Look at how the best two or three products of this kind win their people. Store it: plan {plan:{..}}; a new screen is refused without it, and the critic judges the pictures as these people. A plan that fits any product is not a plan.
2. Information architecture: take away. At most 5 places in the navigation, named by what a person comes to do, not by what the code has; everything else lives inside them, behind one «more» or in the search. Per screen: what is seen without scrolling, the ONE action, at most 9 blocks, each with its why (whose question, wish or fear it serves); a block without a why is cut, and the plan says where it went. One lead that is far larger than the rest, the others follow by weight. For the phone decide anew: what is first, what folds, what goes. The map of transitions (go=screen:app/slug), one realistic data set for all boards.
3. ONE key screen, the one the app lives on, in both sizes at once: 1200-1440 and 390, the same screen= key, the phone rethought for one hand. Its elements are born in the UI kit first (see the UI kit rule). Before that the section map, a line per section of the product: what a person comes here for, what they do, which controls it needs for that (search, filters, sort, period, follow, compare), where it leads. Take it from the code, the plan and the site the owner names (open its sections one by one, not just the home page); show the owner the map when a section's job is unclear. Two sections with the same job or the same layout of cards mean the map is wrong. Then the content model of this screen, a line per block: what real data comes here and in which FORMS (text, picture, video, link with a preview, file, poll, quote, code, a long one, an empty one), who may do what with one item (answer, react, share, edit, report, delete), what changes while it is used (typing, attaching, sending, new, unread, sorted). Draw the block so that all of it has a place. Nothing else yet.
4. shot it and LOOK at the picture, first as the customer: 5 seconds on the first screen, what is it, what is in it for me, what do I press, do I want more? Then as an art director: one lead, straight left edge, even rhythm, one accent, no empty half, same things look the same. If it is boring or crowded, do not polish: cut blocks, make the lead larger, change the picture or the composition, and draw it again. Then critic, fix, shot again. Only a screen you would show as the work of a good studio goes on.
5. The remaining screens in both sizes, from the same UI kit: a new element goes to the kit first. Wire go= links. A redraw replaces the old board (delete it in the same batch), no v2, v3, v4 side by side.
6. States of every list and form: empty, loading, error, offline (and a long text). EmptyState, Skeleton, Banner kind=offline|error, Input error=.. as boards or variants.
7. Finish: check has 0 errors (warnings fixed or reasoned), shot in both themes, critic on every screen; fix every blocker and major; then set {board, status:review}: the owner sees only what passed.
## Craft rules (check and critic hold you to them)
- Colours only by name ($accent, $cover ...): they come from the brand, and the owner can change one there and see every board repainted. A colour you miss goes into the brand first (design set_brand, tokens), then by its name on the board; a raw #hex is only for the light and the scrim on a picture. What stands in two places or on two boards (header, side panel, card, reply, row) is a component: draw it once, make it one with the action component, place it with comp <its name>.
- A block is a working thing, not its outline. A place to post has attachments, a link preview, mentions, a counter and its limits, not one line and a button (comp Editor). A list shows items of different kinds: one with a picture, one with a link, a long one, one with answers under it, your own with its menu; not five equal rows. An item has author, time, state, reactions and actions. A table has sorting, selection, totals; a chart has axes, period and a value under the pointer. For every block ask what the best product of this kind has there, and draw that.
- The UI kit is where elements are born. Need a card, a button, a row, a field, a widget? 1) get lists the components there are: use one, or give it a variant, before making a twin. 2) None fits: draw {scene:"component #Card Карточка w=360 col .."}; it opens on the page UI-кит, with its states. 3) shot it: the second picture shows it beside the whole kit. Beautiful by itself? This brand and no other? The same radius, line, type and spacing as its neighbours? Fix it here, critic it. 4) Only then comp Карточка on the screens. The tool refuses hand-drawn elements and unseen components on a screen; plain layout frames, headings, pictures and poster scenes are drawn in place.
- Less, larger. At most 7 tabs in a row, one row of filters over a list (the rest behind one button), a side menu of 5-10 lines. When everything is important nothing is: one block leads, two or three support it, the rest is a link.
- Kit first: comp Screen/ListRow/Button/Input/Chip/Sheet/EmptyState..., not rects and hand-built rows. A raw frame is for layout only (row, col, gap, pad).
- Size words only: pad=m gap=s r=xl shadow=soft t=sub. No loose numbers (10, 14, 22) and no font= by hand; grid of 8 (4 for small gaps); screen margin 16, blocks 24 apart.
- Type scale of 4 sizes: t=title, h, body, sub/cap; at most 3 weights; nothing under 13 (12 is the floor, only for badges).
- One primary action per screen (one accent button); the rest secondary, ghost or text. Accent colour marks the action and one state, never decoration; status is also an icon or a word.
- A name is not a logo. A product, a project, a coin, a team, an app in the design gets a drawn mark: write an SVG file (paths, one idea from what the thing is: its letter cut in a new way, its object, its move; 1-3 colours, readable at 24 px, no <text>) into .gora/design/images/<name>.svg and place it with rect 40x40 fill=img:<path>/contain; a one-colour mark that follows the theme is vec 40x40 d="M.." fill=$fg. Real brands that exist keep their real logo from the project files; never fake one. Emblems, patterns, diagrams and small illustrations are drawn the same way. A letter in a coloured square is only for a person without a photo.
- On a page for a mouse (900 px and wider) the kit takes its desktop sizes by itself (controls 32-40 px); do not blow them up. One size of control in one row, a Segmented as wide as its words.
- On a phone touch targets are 44 px or more with room around; the main action in the thumb zone (bottom third), a FAB in the bottom right above the bar, never in the flow.
- Navigation the same on every board: same bar, same place, same icons, one icon one meaning, an unknown icon gets a label.
- Real content in the owner's language: names, numbers, times; never lorem, never an invented fact about the owner. The same data on all boards.
- Contrast 4.5:1 for text; use $tokens for colour so both themes follow; look at both themes.
- Sections of a page on the web are Tabs, two to four modes of one list a Segmented (hug on the web), filters are Chips: never a row of grey boxes.
- Icons: one name, one meaning, from the Gora set (get {format:kit} lists them); an icon with an unfamiliar meaning gets a label; none fits: say so, do not substitute.
- Lists are edge-to-edge rows (ListRow line) with 56-64 px height; cards only when rows are not enough.
## What to look at on the picture or the sheet
- the left edge is straight and the margins equal (16)
- the rhythm of gaps is even: 8 inside a group, 24 between groups
- one accent per screen, one primary button
- the bottom bar sits at the bottom and does not move between boards
- no half-empty screen, no clipped or overlapping text
- the same element looks the same on every board
- dark theme: nothing lost, text readable
## Mobile patterns
- Tab bar: 3-5 items, icon+label, the current one in accent; deeper screens (back in AppBar) hide it or keep it, but the same on all.
- A sheet (comp Sheet) for choices and actions on top of a screen, a Dialog only for a destructive or blocking question. Pick lists are sheets, not new screens.
- Forms: labels above fields, one column, wide buttons, the primary at the bottom, errors under the field in words.
- Empty list: what belongs here and one action. Loading: Skeleton of the same shape. Offline: a Banner on top, saved data stays.
## Page rules: a page that sells or tells
1. It sells by answering, in the order the person asks: what is this and what do I get (promise, picture, one action on the first screen); is it true (living proof: real numbers, names, work, people); how does it feel inside (the product itself at work, large); what if (the fear from the plan, answered in words of the person); what do I do now (the same action again). Each block earns the next scroll. Words are short and concrete, about the person, never about how good we are.
2. Direction first, 4 lines in the chat: the ONE image the page is remembered by; the light (where from, warm or cold, what hour); the material (film grain, paper, glass, metal, skin, concrete ...); the voice of the type. All from this product's own world, nothing that would fit any site. Every later choice follows from these.
3. Pictures carry the page. Use the project's own photos first; else studio_models {kind:image}, then generate_image with saveTo .gora/design/images/<name>.png. Write the prompt like a shot list: subject and action, lens and angle, light, palette, texture, the empty side where the words go; the same last sentence of style in every prompt, and the first picture as inputPaths of the next so they are one shoot. No text or logos inside a picture. One hero 16:9 or wider, then covers. Put it with fill=img:<path>/cover. A grey or one-colour box with a word on it is not a cover.
4. The first screen is a poster: the picture bleeds to all four edges (abs 0,0, full width, 640-900 high), the words stand IN it, on its quiet side. A scrim makes them readable and grows the page out of the picture: a rect over it with fill=lin(180,$bg/0,$bg) and one more at the side of the words. One action.
5. Depth: at least three planes. Behind: the picture, soft (blur=) or dark. Middle: the giant word (t=mega, or font=/800/160-280) partly behind the subject. In front: the subject cut out (a PNG with a transparent background) or a cropped, blurred object at the edge, and a glass plate (fill=#ffffff14 bblur=24 stroke=#ffffff26/1/in). Planes overlap and run off the frame.
6. Light, not decoration: a gradient is a lamp. One source: ellipse abs, fill=rad(<colour of the picture>,<same>/0), blur=80-160, blend=screen (dark) or multiply (light), behind the subject. Tint pictures into one palette with a rect in the page colour, blend=color or soft-light. Grain over everything: rect abs full size fill=img:gora:grain/tile blend=overlay op=.12. No purple-to-blue sky, no glow on every card. On a picture that is dark in both themes write the colours of text and tabs yourself: theme tokens turn dark there in the light theme.
7. Scale has nerve: the largest type is 6-12 times the body, set tight (ls negative, lh about 0.9-1.0), 1-6 words, cropped by the edge when that is stronger; beside it something tiny and exact (a time, a place, a number, a caption in mono 12-13). The middle sizes stay quiet.
8. Rhythm: no two neighbouring sections have the same layout. Alternate full-bleed picture, dense information, one line in a lot of air, an asymmetric pair (7+5, 8+4 columns), a horizontal strip that runs off the right edge. Not one row of three equal cards after another; at least once the grid is broken on purpose.
9. A dense front page (news, markets, a shop) keeps its density: one lead story with a big picture and its headline on it, two or three of the next size, then compact lists with small pictures; labels, times and prices are live and aligned.
10. Motion is drawn as frames: 3-5 boards of the same scene (arrive, turn, reveal, rest), the same nodes moved, scaled or relit, joined by go=screen:.. anim=dissolve ms=900 ease=inout; under each a one-line note on what moves, how long, with what easing.
11. The brand serves the page. If the brand forbids pictures, gradients or depth and the owner asked for rich, change the brand (set_brand) and say so; do not hide behind it. Read type from the brand fonts: a display face with character, not the default sans.
12. Judge the picture like an art director: would somebody stop scrolling? Cover the logo: does it still belong to this product only? If the honest answer is no, change the picture, the scale or the light, not the paddings.
Example of a first screen (planes: picture, light, word, subject, scrim, grain, words):
frame #poster "Первый экран" 1200x860 fill=$bg
  rect n=Hero abs 0,0 1200x860 fill=img:.gora/design/images/hero.png/cover
  ellipse n=Light abs 640,-160 760x760 fill=rad(#ffb36b,#ffb36b/0) blur=120 blend=screen op=.7
  text n=Word abs -14,470 1240x230 "ВЫСОТА" font=/800/260/230 ls=-12 c=#ffffff lines=1
  rect n=Subject abs 560,90 560x770 fill=img:.gora/design/images/climber-cutout.png/contain
  rect n=Scrim abs 0,430 1200x430 fill=lin(180,$bg/0,$bg)
  rect n=Grain abs 0,0 1200x860 fill=img:gora:grain/tile blend=overlay op=.12
  col abs 48,690 430x120 gap=l
    text "Семь дней выше облаков" t=display c=#ffffff
    row gap=m ai=center
      comp Button "Выбрать маршрут" go=screen:web/routes
      text "42.65° N · 06:14" font=/500/13 c=#ffffffb3
## Example of a tool: the key screen in 7 lines (390 wide, one draw; shot it next)
comp Screen "Чаты" tabs="home:Главная,message:Чаты:3,star:Пространства,calendar:План" active=1 fab=plus actions=search status
  frame col pad=12,16 w=fill
    comp Segmented items="Все,Ждут,В работе" active=0
  comp SectionHeader "Ждут вас" count=1
  comp ListRow "Склад · миграция" sub="Спрашивает: выкатить сейчас?" icon=message meta="12:40" badge=1 line go=screen:app/chat
  comp SectionHeader "Сегодня"
  comp ListRow "Макеты клиента" sub="Kimi · рисует экраны" icon=image meta="11 мин" line go=screen:app/chat
  comp ListRow "Экспорт CSV" sub="Готово, файл в Файлах" icon=file-text meta="Вчера" line go=screen:app/chat
Then: shot, look, fix. Empty variant: the same comp Screen with comp EmptyState "Чатов пока нет" icon=message text=".." action="Новый чат" in its body. get {format:kit} lists the keys of every component."#;
