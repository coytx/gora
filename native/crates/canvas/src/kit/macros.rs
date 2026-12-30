//! The app kit: components that expand into plain frames. A macro is a function of its keys and flags to scene text. `@slot` in that
//! text is where the children of the line go, `@abs` where the overlays among them go.
use crate::compact::text::{num_text, quote as q, units};
use crate::js;
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use std::sync::LazyLock;

/// Why a macro cannot be built: message and hint.
pub(crate) type Refusal = (String, Option<String>);
type Out = Result<String, Refusal>;

const STATES: [&str; 6] = ["disabled", "loading", "pressed", "selected", "focus", "error"];

/// Names of the kit macros as written (for hints and the catalog).
pub const MACRO_NAMES: [&str; 31] = ["Button", "IconButton", "Input", "Search", "Chip", "Badge", "Avatar", "Divider", "StatusDot", "ListRow", "SettingRow", "SectionHeader", "Card", "Section", "AppBar", "TabBar", "Segmented", "Tabs", "Editor", "Sheet", "Dialog", "Fab", "Toast", "Bubble", "ToolStep", "Composer", "QuestionCard", "EmptyState", "Banner", "Skeleton", "Screen"];

const RU_BUTTON: &str = "Кнопка";
const RU_SEND: &str = "Отправить";
const RU_TITLE: &str = "Заголовок";
const RU_TABS: &str = "home:Главная,search:Поиск,user:Профиль";
const RU_SEARCH: &str = "Поиск";
const RU_PLACEHOLDER: &str = "Введите";
const RU_COMPOSE: &str = "Сообщение";
const RU_QUESTION: &str = "Вопрос";
const RU_CHIP: &str = "Метка";
const RU_EMPTY: &str = "Пока пусто";
const RU_OPTIONS: &str = "Да|Нет";
const RU_TOAST: &str = "Готово";
const RU_DIALOG: &str = "Подтвердите";
const RU_CANCEL: &str = "Отмена";

pub(crate) struct Args<'a> {
    kv: IndexMap<String, &'a str>,
    flags: &'a IndexSet<String>,
    /// A flag the macro turns on by itself.
    forced: Option<&'static str>,
}

impl<'a> Args<'a> {
    pub(crate) fn new(kvs: &'a [(String, String)], flags: &'a IndexSet<String>) -> Self {
        let kv = kvs.iter().map(|(k, v)| (k.to_lowercase(), v.as_str())).collect();
        Args { kv, flags, forced: None }
    }
    /// A key's value; a missing or empty one is nothing.
    fn get(&self, key: &str) -> Option<&'a str> {
        self.kv.get(key).copied().filter(|v| !v.is_empty())
    }
    /// A flag (`wide`) or a key given with a value that is not `0`, `no`, `off` or `false`.
    fn has(&self, key: &str) -> bool {
        self.forced == Some(key) || self.flags.contains(key) || self.kv.get(key).is_some_and(|v| !["0", "no", "off", "false"].contains(&v.to_lowercase().as_str()))
    }
    fn state(&self) -> Option<&'a str> {
        self.kv.get("state").copied().or_else(|| STATES.into_iter().find(|s| self.flags.contains(*s)))
    }
    fn first(&self, keys: &[&str]) -> Option<&'a str> {
        keys.iter().find_map(|k| self.get(k))
    }
}

/// A line with children: the children are indented under it. Empty ones are skipped.
fn node(line: impl Into<String>, kids: Vec<Option<String>>) -> String {
    let mut out = line.into();
    for kid in kids.into_iter().flatten().filter(|k| !k.is_empty()) {
        for l in kid.split('\n') {
            out.push_str("\n  ");
            out.push_str(l);
        }
    }
    out
}

fn icon(name: &str, size: impl std::fmt::Display, color: &str) -> String {
    format!("frame n={name} {size}x{size} icon={name} stroke={color}")
}

fn text(value: &str, style: impl AsRef<str>) -> String {
    format!("text {} {}", q(value), style.as_ref())
}

fn pick<'t, T>(what: &str, table: &'t [(&str, T)], v: Option<&str>, dflt: &str) -> Result<&'t T, Refusal> {
    let key = v.unwrap_or(dflt).to_lowercase();
    table.iter().find(|e| e.0 == key).map(|e| &e.1).ok_or_else(|| bad(what, v.unwrap_or("undefined"), &table.iter().map(|e| e.0).collect::<Vec<_>>()))
}

fn bad(what: &str, v: &str, keys: &[&str]) -> Refusal {
    (format!("{what}={v} does not exist"), Some(format!("{what}: {}", keys.join(", "))))
}

fn initials(s: &str) -> String {
    static LETTER: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"[\p{L}\p{N}]").ok());
    let Some(letter) = LETTER.as_ref() else { return "?".into() };
    let out: String = js::trim(s).split(js::is_space).filter_map(|w| letter.find(w)).take(2).map(|m| m.as_str()).collect();
    if out.is_empty() { "?".into() } else { out.to_uppercase() }
}

fn list(v: Option<&str>, sep: char) -> Vec<&str> {
    v.unwrap_or("").split(sep).map(js::trim).filter(|s| !s.is_empty()).collect()
}

fn dim(v: Option<&str>, dflt: f64) -> f64 {
    v.and_then(js::number).filter(|n| n.is_finite() && *n > 0.0).unwrap_or(dflt)
}

/// `Number(v ?? "0")`, for an index.
fn index_of(v: Option<&str>) -> f64 {
    js::number(v.unwrap_or("0")).unwrap_or(f64::NAN)
}

fn is_at(i: usize, active: f64) -> bool {
    i as f64 == active
}

/// Opacity of a state; a pressed element is a notch darker, a disabled one is faded.
fn state_opacity(st: Option<&str>) -> String {
    match st {
        Some("disabled") => " op=0.4".into(),
        Some("loading") => " op=0.85".into(),
        Some("pressed") => " op=0.82".into(),
        _ => String::new(),
    }
}

// ---- buttons ----
/// `(fill, text colour, stroke)`.
const BUTTON_KINDS: [(&str, (&str, &str, &str)); 5] = [
    ("primary", ("$accent", "$accentFg", "")),
    ("secondary", ("$surface", "$fg", "$border/1/in")),
    ("ghost", ("none", "$accent", "")),
    ("danger", ("$danger", "$accentFg", "")),
    ("soft", ("$accentSoft", "$accent", "")),
];
/// `(height, side padding, font, radius, icon)`.
type ButtonSize = (u32, u32, u32, &'static str, u32);
const BUTTON_SIZES: [(&str, ButtonSize); 3] = [("s", (44, 14, 14, "m", 18)), ("m", (48, 20, 16, "l", 20)), ("l", (56, 24, 17, "l", 22))];
/// The same sizes for a mouse, on a page of 900 px and wider (the flag `web`, set by itself there).
const BUTTON_SIZES_WEB: [(&str, ButtonSize); 3] = [("s", (32, 12, 13, "s", 16)), ("m", (36, 16, 14, "m", 16)), ("l", (44, 20, 16, "m", 18))];

fn button(a: &Args) -> Out {
    let &(fill, fg, stroke) = pick("kind", &BUTTON_KINDS, a.get("kind"), "primary")?;
    let sizes = if a.has("web") { &BUTTON_SIZES_WEB } else { &BUTTON_SIZES };
    let &(h, pad_x, font, r, icon_size) = pick("size", sizes, a.get("size"), "m")?;
    let st = a.state();
    let label = a.first(&["_", "label", "title"]).unwrap_or(RU_BUTTON);
    let ic = a.get("icon");
    let stroke = if stroke.is_empty() { String::new() } else { format!(" stroke={stroke}") };
    let loading = st == Some("loading");
    Ok(node(
        format!(
            "row n=Button jc=center ai=center gap={} pad=0,{pad_x} h={h} r={r} fill={fill}{stroke} role=button w={}{}",
            if font <= 14 { 6 } else { 8 },
            if a.has("wide") { "fill" } else { "hug" },
            state_opacity(st)
        ),
        vec![
            loading.then(|| icon("loader", icon_size, fg)),
            ic.filter(|_| !loading).map(|ic| icon(ic, icon_size, fg)),
            Some(text(label, format!("t=btn size={font} c={fg} auto=wh"))),
        ],
    ))
}

fn icon_button(a: &Args) -> Out {
    let Some(ic) = a.get("icon") else { return Err(("IconButton needs icon=<name>".into(), None)) };
    let kinds = [("ghost", ("none", "$fg")), ("soft", ("$surface2", "$fg")), ("primary", ("$accent", "$accentFg")), ("danger", ("$danger", "$accentFg"))];
    let &(fill, fg) = pick("kind", &kinds, a.get("kind"), "ghost")?;
    let web = a.has("web");
    let s = dim(a.get("size"), if web { 36.0 } else { 44.0 });
    let glyph = if s >= 40.0 { 24 } else if web { 18 } else { 20 };
    let side = num_text(s);
    Ok(node(
        format!("row n={ic} {side}x{side} jc=center ai=center r={} fill={fill} role=button{}", if web { "m" } else { "full" }, state_opacity(a.state())),
        vec![Some(icon(ic, glyph, fg))],
    ))
}

// ---- fields ----
fn input(a: &Args) -> Out {
    let st = a.state().or_else(|| a.get("error").map(|_| "error"));
    let stroke = match st {
        Some("error") => "$danger/1.5/in",
        Some("focus") => "$accent/2/in",
        _ => "$border/1/in",
    };
    let value = a.first(&["value", "_"]);
    let (ic, trail) = (a.get("icon"), a.get("trail"));
    let hint = a.first(&["error", "hint"]);
    let web = a.has("web");
    let disabled = st == Some("disabled");
    let field = node(
        format!(
            "row n=Field ai=center gap=8 pad=0,{} h={} r={} fill={} stroke={stroke} role=input{}",
            if web { 12 } else { 14 },
            if web { 40 } else { 48 },
            if web { "m" } else { "l" },
            if disabled { "$surface2" } else { "$bg" },
            if disabled { " op=0.6" } else { "" }
        ),
        vec![
            ic.map(|ic| icon(ic, if web { 16 } else { 20 }, "$muted")),
            Some(text(
                value.or_else(|| a.get("placeholder")).unwrap_or(RU_PLACEHOLDER),
                format!("t=body{} c={} w=fill", if web { " size=14" } else { "" }, if value.is_some() { "$fg" } else { "$muted" }),
            )),
            trail.map(|t| icon(t, 20, "$muted")),
        ],
    );
    Ok(node(
        "col n=Input gap=6",
        vec![
            a.get("label").map(|l| text(l, "t=label c=$fg")),
            Some(field),
            hint.map(|h| text(h, format!("t=cap c={}", if st == Some("error") { "$danger" } else { "$muted" }))),
        ],
    ))
}

fn search(a: &Args) -> Out {
    let value = a.get("value");
    let web = a.has("web");
    Ok(node(
        format!(
            "row n=Search ai=center gap=8 pad=0,{} h={} r={} fill=$surface2 role=input{}",
            if web { 12 } else { 14 },
            if web { 36 } else { 44 },
            if web { "m" } else { "full" },
            if a.has("focus") { " stroke=$accent/2/in" } else { "" }
        ),
        vec![
            Some(icon("search", if web { 16 } else { 20 }, "$muted")),
            Some(text(
                a.first(&["value", "_", "placeholder"]).unwrap_or(RU_SEARCH),
                format!("t=body{} c={} w=fill", if web { " size=14" } else { "" }, if value.is_some() { "$fg" } else { "$muted" }),
            )),
        ],
    ))
}

// ---- small things ----
fn chip(a: &Args) -> Out {
    let on = a.has("on") || a.has("selected");
    let fg = if on { "$accentFg" } else { "$fg" };
    let web = a.has("web");
    Ok(node(
        format!(
            "row n=Chip w=hug jc=center ai=center gap=6 pad=0,{} h={} r=full {} role=chip{}",
            if web { 12 } else { 14 },
            if web { 32 } else { 36 },
            if on { "fill=$accent" } else { "fill=$surface stroke=$border/1/in" },
            if a.has("disabled") { " op=0.4" } else { "" }
        ),
        vec![
            a.get("icon").map(|ic| icon(ic, 16, fg)),
            Some(text(a.first(&["_", "label"]).unwrap_or(RU_CHIP), format!("t=label c={fg}{} auto=wh", if on { " weight=600" } else { "" }))),
            a.get("count").map(|c| text(c, format!("t=cap size=13 c={} auto=wh", if on { "$accentFg/0.8" } else { "$muted" }))),
        ],
    ))
}

const BADGE_KINDS: [(&str, (&str, &str)); 5] = [
    ("accent", ("$accent", "$accentFg")),
    ("success", ("$success/0.16", "$success")),
    ("warning", ("$warning/0.16", "$warning")),
    ("danger", ("$danger", "$accentFg")),
    ("muted", ("$surface2", "$muted")),
];

fn badge(a: &Args) -> Out {
    let &(fill, fg) = pick("kind", &BADGE_KINDS, a.get("kind"), "accent")?;
    Ok(node(
        format!("row n=Badge w=hug jc=center ai=center minw=20 h=20 pad=0,6 r=full fill={fill}"),
        vec![Some(text(a.first(&["_", "label"]).unwrap_or("1"), format!("font=Geist/600/12/16 c={fg} auto=wh")))],
    ))
}

fn avatar(a: &Args) -> Out {
    let kinds = [("soft", ("$accentSoft", "$accent")), ("accent", ("$accent", "$accentFg")), ("muted", ("$surface2", "$muted"))];
    let &(fill, fg) = pick("kind", &kinds, a.get("kind"), "soft")?;
    let s = dim(a.get("size"), 40.0);
    let who = a.first(&["_", "label", "text", "name"]).unwrap_or("?");
    let dot_color = match a.get("dot").unwrap_or("ok") {
        "warn" => "$warning",
        "err" => "$danger",
        "idle" => "$muted",
        _ => "$success",
    };
    let shown = if units(who) > 2 { initials(who) } else { who.to_string() };
    let (font, line) = if s <= 32.0 { (12, 16) } else if s <= 44.0 { (16, 20) } else { (20, 24) };
    let side = num_text(s);
    let at = num_text(s - 12.0);
    Ok(node(
        format!("row n=Avatar jc=center ai=center {side}x{side} r=full fill={fill}"),
        vec![
            Some(text(&shown, format!("font=Geist/600/{font}/{line} c={fg} auto=wh"))),
            a.has("dot").then(|| format!("frame n=Dot abs {at},{at} 12x12 r=full fill={dot_color} stroke=$bg/2/out")),
        ],
    ))
}

fn divider(a: &Args) -> Out {
    Ok(if a.has("inset") {
        node("row n=Divider pad=0,0,0,16", vec![Some("rect h=1 w=fill fill=$border".into())])
    } else {
        "rect n=Divider h=1 w=fill fill=$border".into()
    })
}

fn status_dot(a: &Args) -> Out {
    let kinds = [("ok", "$success"), ("warn", "$warning"), ("err", "$danger"), ("idle", "$muted"), ("run", "$accent")];
    let color = pick("kind", &kinds, a.get("kind"), "ok")?;
    Ok(node("row n=StatusDot w=hug ai=center gap=6", vec![Some(format!("ellipse 8x8 fill={color}")), a.first(&["_", "label"]).map(|l| text(l, "t=cap auto=wh"))]))
}

// ---- rows ----
/// The switch is a 46x28 track inside a 52x44 touch box (the box is the pressable).
fn switch_knob(on: bool) -> String {
    let track = node(
        format!("row n=Switch 46x28 ai=center pad=2 r=full fill={} jc={}", if on { "$accent" } else { "$border" }, if on { "end" } else { "start" }),
        vec![Some("ellipse 24x24 fill=#ffffff shadow=soft".into())],
    );
    node("row n=SwitchHit 52x44 jc=center ai=center role=switch", vec![Some(track)])
}

fn list_row(a: &Args) -> Out {
    let kind = a.get("kind").unwrap_or("plain");
    if !["plain", "card"].contains(&kind) {
        return Err(bad("kind", kind, &["plain", "card"]));
    }
    let st = a.state();
    let (ic, av) = (a.get("icon"), a.get("avatar"));
    let meta = a.first(&["meta", "value"]);
    let sw = a.get("switch");
    let web = a.has("web");
    let bg = match st {
        Some("selected") => "$accentSoft",
        Some("pressed") => "$surface2",
        _ if kind == "card" => "$bg",
        _ => "none",
    };
    let frame = if kind == "card" { "r=l stroke=$border/1/in" } else if a.has("line") { "stroke=$border/1/in sides=0,0,1,0" } else { "" };
    let size14 = if web { " size=14" } else { "" };
    let lead = ic.map(|ic| {
        node(
            format!("row n=Lead {} jc=center ai=center r={} fill=$surface2", if web { "32x32" } else { "40x40" }, if web { "m" } else { "l" }),
            vec![Some(icon(ic, if web { 18 } else { 22 }, if st == Some("selected") { "$accent" } else { "$fg" }))],
        )
    });
    let words = node(
        "col n=Text gap=2 w=fill",
        vec![Some(text(a.first(&["_", "title"]).unwrap_or(RU_TITLE), format!("t=body{size14} weight=500 c=$fg"))), a.get("sub").map(|s| text(s, "t=sub"))],
    );
    Ok(node(
        format!(
            "row n=ListRow ai=center gap=12 pad={} minh={} w=fill fill={bg}{} role=link{}",
            if web { "8,12" } else { "10,16" },
            if web { 44 } else { 56 },
            if frame.is_empty() { String::new() } else { format!(" {frame}") },
            if st == Some("disabled") { " op=0.4" } else { "" }
        ),
        vec![
            lead,
            av.map(|av| format!("comp Avatar {} size={}", q(av), if web { 32 } else { 40 })),
            Some(words),
            meta.map(|m| text(m, "t=sub auto=wh")),
            a.get("badge").map(|b| format!("comp Badge {}", q(b))),
            a.has("chev").then(|| icon("chevron-right", 20, "$muted")),
            sw.map(|s| switch_knob(s != "off" && s != "0")),
            (a.has("switch") && sw.is_none()).then(|| switch_knob(true)),
        ],
    ))
}

/// A SettingRow is a ListRow that shows its chevron unless it holds a switch.
fn setting_row(a: &Args) -> Out {
    if a.has("chev") || a.has("switch") || a.get("switch").is_some() {
        return list_row(a);
    }
    list_row(&Args { kv: a.kv.clone(), flags: a.flags, forced: Some("chev") })
}

fn section_header(a: &Args) -> Out {
    let web = a.has("web");
    let action = a.get("action");
    let pad = if web { "0" } else if action.is_some() { "8,16,0,16" } else { "16,16,8,16" };
    Ok(node(
        format!("row n=SectionHeader ai=center gap=8 pad={pad} w=fill"),
        vec![
            Some(text(a.first(&["_", "title"]).unwrap_or(RU_TITLE), "t=h auto=wh")),
            a.get("count").map(|c| text(c, "t=sub auto=wh")),
            Some("row n=Fill w=fill h=1".into()),
            action.map(|act| node(format!("row n=Action h={} minw=44 jc=end ai=center role=link", if web { 32 } else { 44 }), vec![Some(text(act, "t=label c=$accent auto=wh"))])),
        ],
    ))
}

// ---- containers ----
fn card(a: &Args) -> Out {
    let kinds = [("outline", "fill=$bg stroke=$border/1/in"), ("flat", "fill=$surface"), ("raised", "fill=$bg shadow=soft")];
    let look = pick("kind", &kinds, a.get("kind"), "outline")?;
    Ok(node(format!("col n=Card gap=12 pad=16 w=fill r=xl {look}"), vec![Some("@slot".into())]))
}

fn section(a: &Args) -> Out {
    Ok(node("col n=Section gap=12 w=fill", vec![a.first(&["_", "title"]).map(|t| text(t, "t=h")), Some("@slot".into())]))
}

// ---- bars ----
fn app_bar(a: &Args) -> Out {
    let back = a.has("back");
    let title = a.first(&["_", "title"]).unwrap_or(RU_TITLE);
    let heading = match a.get("sub") {
        Some(sub) => node("col n=Heading gap=0 w=fill", vec![Some(text(title, "t=title size=20 lh=26")), Some(text(sub, "t=cap"))]),
        None => text(title, "t=title size=22 lh=28 w=fill"),
    };
    let mut kids = vec![back.then(|| "comp IconButton icon=arrow-left go=back n=Back".to_string()), Some(heading)];
    kids.extend(list(a.get("actions"), ',').into_iter().map(|x| Some(format!("comp IconButton icon={x}"))));
    Ok(node(format!("row n=AppBar ai=center gap=4 pad=0,8,0,{} w=fill h=56", if back { 4 } else { 16 }), kids))
}

fn tab_bar(a: &Args) -> Out {
    let items = list(Some(a.first(&["items", "tabs"]).unwrap_or(RU_TABS)), ',');
    let active = index_of(a.get("active"));
    let labels = a.get("labels").unwrap_or("all");
    if !["active", "all", "none"].contains(&labels) {
        return Err(bad("labels", labels, &["active", "all", "none"]));
    }
    let kids = items
        .into_iter()
        .enumerate()
        .map(|(i, item)| {
            let mut parts: Vec<&str> = item.split(':').collect();
            let ic = parts[0];
            let counted = parts.len() > 2 && parts.last().is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
            let num = if counted { parts.pop() } else { None };
            let joined = parts.get(1..).map(|p| p.join(":")).unwrap_or_default();
            let label = if joined.is_empty() { ic } else { &joined };
            let on = is_at(i, active);
            let color = if on { "$accent" } else { "$muted" };
            let count = num.map(|n| {
                node("row n=Count 13,-4 jc=center ai=center minw=16 h=16 pad=0,4 r=full fill=$danger stroke=$bg/2/out", vec![Some(text(n, "font=Geist/600/12/14 c=$accentFg auto=wh"))])
            });
            let glyph = node("frame n=Glyph 24x24", vec![Some(format!("frame 0,0 24x24 icon={ic} stroke={color}")), count]);
            let word = (labels != "none").then(|| {
                let faded = if labels == "active" && !on { " op=0" } else { "" };
                text(label, format!("font=Geist/{}/12/16 c={color} ta=center lines=1{faded}", if on { 600 } else { 500 }))
            });
            Some(node(format!("col n=Tab-{ic} ai=center jc=center gap=2 w=fill h=48 role=tab"), vec![Some(glyph), word]))
        })
        .collect();
    Ok(node("row n=TabBar w=fill pad=6,8,24,8 jc=between fill=$bg stroke=$border/1/in sides=1,0,0,0", kids))
}

fn segmented(a: &Args) -> Out {
    let items = list(a.get("items"), ',');
    let active = index_of(a.get("active"));
    if items.is_empty() {
        return Err(("Segmented needs items=A,B,C".into(), None));
    }
    let web = a.has("web");
    let w = if web || a.has("hug") { "hug" } else { "fill" };
    // the parts take a press over the full height of the track; what is seen of the picked one is a pill inside it
    let (h, inner, inset, pad_x, r, ri, font) = if web { (36, 30, 3, 14, "m", "s", 14) } else { (44, 36, 4, if w == "hug" { 16 } else { 4 }, "l", "m", 0) };
    let size = if font != 0 { format!(" size={font}") } else { String::new() };
    let kids = items
        .into_iter()
        .enumerate()
        .map(|(i, item)| {
            let on = is_at(i, active);
            let word = text(item, format!("t=label{size} c={} weight=500 lines=1 auto=wh", if on { "$fg" } else { "$fg/0.68" }));
            let pill = node(format!("row n=Pill w={w} h={inner} pad=0,{pad_x} jc=center ai=center r={ri}{}", if on { " fill=$raised shadow=soft" } else { "" }), vec![Some(word)]);
            Some(node(format!("row n=Seg-{} w={w} h={h} jc=center ai=center role=tab", i + 1), vec![Some(pill)]))
        })
        .collect();
    Ok(node(format!("row n=Segmented w={w} h={h} pad=0,{inset} r={r} fill=$surface2"), kids))
}

/// `/^(.*):(\d+)$/`
fn counted(item: &str) -> Option<(&str, &str)> {
    let (head, n) = item.rsplit_once(':')?;
    let ok = !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && !head.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
    ok.then_some((head, n))
}

/// Sections of a page: words on a hairline, the current one underlined.
fn tabs(a: &Args) -> Out {
    let items = list(a.get("items"), ',');
    let active = index_of(a.get("active"));
    let web = a.has("web");
    let h = if web { 40 } else { 48 };
    if items.is_empty() {
        return Err(("Tabs needs items=A,B:12,C".into(), None));
    }
    let kids = items
        .into_iter()
        .enumerate()
        .map(|(i, item)| {
            let on = is_at(i, active);
            let m = counted(item);
            let word = text(
                m.map_or(item, |m| m.0),
                format!("t=label size={} c={}{} auto=wh", if web { 14 } else { 16 }, if on { "$fg" } else { "$muted" }, if on { " weight=600" } else { "" }),
            );
            Some(node(
                format!("row n=Tab-{} w=hug h={h} minw=44 gap=8 jc=center ai=center role=tab{}", i + 1, if on { " stroke=$fg/2/in sides=0,0,2,0" } else { "" }),
                vec![Some(word), m.map(|m| text(m.1, "t=cap c=$muted auto=wh"))],
            ))
        })
        .collect();
    Ok(node(format!("row n=Tabs w=fill h={h} gap=24 ai=end stroke=$border/1/in sides=0,0,1,0"), kids))
}

/// `/\.(png|jpe?g|webp|gif)$/i`
fn is_picture(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(_, e)| ["png", "jpg", "jpeg", "webp", "gif"].iter().any(|x| e.eq_ignore_ascii_case(x)))
}

/// A field people post with: the words, what is attached to them, a link's preview, the tools and the button.
fn editor(a: &Args) -> Out {
    let web = a.has("web");
    let value = a.get("value");
    let tools = list(Some(a.get("tools").unwrap_or("image,link,paperclip,at-sign")), ',');
    let files = list(a.get("files"), ',');
    let (image, link, error, who) = (a.get("image"), a.get("link"), a.get("error"), a.get("who"));
    let mut parts = link.unwrap_or("").split('|');
    let title = parts.next().unwrap_or("");
    let host = parts.next();
    let hit = if web { 32 } else { 44 };
    let preview = link.map(|_| {
        node(
            "row n=Link w=fill gap=10 pad=10,12 ai=center r=m fill=$surface",
            vec![
                Some(icon("link", 16, "$muted")),
                Some(node("col w=fill gap=2", vec![Some(text(title, "t=label c=$fg lines=1 w=fill")), host.filter(|h| !h.is_empty()).map(|h| text(h, "t=cap c=$muted"))])),
                Some(icon("x", 16, "$muted")),
            ],
        )
    });
    let attached = (!files.is_empty()).then(|| {
        let rows = files
            .iter()
            .map(|f| {
                Some(node(
                    "row n=File gap=6 pad=0,10 h=32 ai=center r=m fill=$surface",
                    vec![Some(icon(if is_picture(f) { "image" } else { "file-text" }, 16, "$muted")), Some(text(f, "t=cap size=13 c=$fg auto=wh")), Some(icon("x", 14, "$muted"))],
                ))
            })
            .collect();
        node("row n=Files w=fill gap=8 wrap", rows)
    });
    let content = node(
        format!("col n=Content w=fill gap=10 minh={} pad=5,0", if value.is_some() { 32 } else { 56 }),
        vec![
            Some(text(
                a.first(&["value", "_", "placeholder"]).unwrap_or(RU_PLACEHOLDER),
                format!("t=body{} c={} w=fill", if web { " size=14" } else { "" }, if value.is_some() { "$fg" } else { "$muted" }),
            )),
            image.map(|i| format!("rect n=Image w=fill h=180 r=m fill=img:{i}/cover")),
            preview,
            attached,
        ],
    );
    let body = node("row n=Body w=fill gap=12 pad=14,14,6,14 ai=start", vec![who.map(|w| format!("comp Avatar {} size=32", q(w))), Some(content)]);
    let mut tool_kids: Vec<Option<String>> = tools
        .iter()
        .map(|t| Some(node(format!("row n={t} {hit}x{hit} jc=center ai=center r=m role=button"), vec![Some(icon(t, if web { 18 } else { 22 }, "$muted"))])))
        .collect();
    tool_kids.push(Some("row n=Space w=fill h=1".into()));
    tool_kids.push(error.or_else(|| a.get("count")).map(|t| text(t, format!("t=cap c={} auto=wh", if error.is_some() { "$danger" } else { "$muted" }))));
    tool_kids.push(Some("row n=Gap w=8 h=1".into()));
    tool_kids.push(Some(format!("comp Button {}{}", q(a.get("action").unwrap_or(RU_SEND)), if web { " web" } else { " size=s" })));
    let bar = node(format!("row n=Tools w=fill gap={} pad=6,8,8,{} ai=center", if web { 2 } else { 0 }, if who.is_some() { 50 } else { 8 }), tool_kids);
    let stroke = if error.is_some() { "$danger/1.5/in" } else if a.has("focus") { "$accent/2/in" } else { "$border/1/in" };
    Ok(node(format!("col n=Editor w=fill r=l fill=$raised stroke={stroke} role=input"), vec![Some(body), Some(bar)]))
}

// ---- overlays ----
fn sheet(a: &Args) -> Out {
    let panel = node(
        "col n=Panel w=fill gap=12 pad=8,16,28,16 r=24,24,0,0 fill=$bg shadow=float",
        vec![
            Some(node("row n=Handle w=fill jc=center", vec![Some("rect 40x4 r=2 fill=$border".into())])),
            a.first(&["_", "title"]).map(|t| text(t, "t=h")),
            Some("@slot".into()),
        ],
    );
    Ok(node("col n=Sheet abs 0,0 390x844 constraints=lr,tb jc=end fill=$overlay", vec![Some(panel)]))
}

fn dialog(a: &Args) -> Out {
    let fallback = format!("{RU_CANCEL}|OK");
    let actions = list(Some(a.get("actions").unwrap_or(&fallback)), '|');
    let last = actions.len().checked_sub(1);
    let buttons = actions
        .iter()
        .enumerate()
        .map(|(i, x)| Some(format!("comp Button {} size=m grow kind={}", q(x), if Some(i) == last { "primary" } else { "secondary" })))
        .collect();
    let card = node(
        "col n=Card w=fill gap=8 pad=20 r=xl fill=$bg shadow=float",
        vec![
            Some(text(a.first(&["_", "title"]).unwrap_or(RU_DIALOG), "t=h")),
            a.get("text").map(|t| text(t, "t=sub")),
            Some("@slot".into()),
            Some(node("row n=Actions w=fill gap=8", buttons)),
        ],
    );
    Ok(node("col n=Dialog abs 0,0 390x844 constraints=lr,tb jc=center ai=center pad=0,24 fill=$overlay", vec![Some(card)]))
}

fn fab(a: &Args) -> Out {
    let count = a.get("badge").map(|b| {
        node("row n=Count abs 34,-4 jc=center ai=center minw=20 h=20 pad=0,5 r=full fill=$danger stroke=$bg/2/out", vec![Some(text(b, "font=Geist/600/12/16 c=$accentFg auto=wh"))])
    });
    Ok(node(
        "row n=Fab abs 318,694 56x56 constraints=r,b jc=center ai=center r=full fill=$accent shadow=float role=button",
        vec![Some(icon(a.get("icon").unwrap_or("plus"), 24, "$accentFg")), count],
    ))
}

fn toast(a: &Args) -> Out {
    Ok(node(
        "row n=Toast ai=center gap=8 pad=12,16 r=full fill=$fg w=hug",
        vec![a.get("icon").map(|i| icon(i, 18, "$bg")), Some(text(a.get("_").unwrap_or(RU_TOAST), "t=label c=$bg auto=wh"))],
    ))
}

// ---- chat ----
fn bubble(a: &Args) -> Out {
    let from = a.get("from").unwrap_or("agent");
    if from != "me" && from != "agent" {
        return Err(bad("from", from, &["me", "agent"]));
    }
    let me = from == "me";
    let body = node(
        format!("col n=Body w=hug maxw=300 pad=10,14 r={} fill={}", if me { "18,18,4,18" } else { "18,18,18,4" }, if me { "$accent" } else { "$surface2" }),
        vec![Some(text(a.get("_").unwrap_or(""), format!("t=body c={}", if me { "$accentFg" } else { "$fg" })))],
    );
    Ok(node(
        format!("col n=Bubble w=fill gap=4 ai={}", if me { "end" } else { "start" }),
        vec![Some(body), a.get("time").map(|t| text(t, format!("t=cap ta={}", if me { "right" } else { "left" })))],
    ))
}

fn tool_step(a: &Args) -> Out {
    let st = a.get("state").unwrap_or(if a.has("error") { "error" } else if a.has("loading") { "run" } else { "done" });
    let (ic, color) = match st {
        "run" => ("loader", "$accent"),
        "done" => ("check", "$success"),
        "error" => ("x", "$danger"),
        _ => return Err(bad("state", st, &["run", "done", "error"])),
    };
    let words = node("col n=Text gap=0 w=fill", vec![Some(text(a.first(&["_", "title"]).unwrap_or(RU_TITLE), "t=label")), a.get("sub").map(|s| text(s, "t=cap"))]);
    Ok(node("row n=ToolStep ai=center gap=10 pad=10,12 w=fill r=l fill=$surface", vec![Some(icon(ic, 20, color)), Some(words)]))
}

fn composer(a: &Args) -> Out {
    let model = a.get("model").map(|m| {
        node("row n=Model ai=center gap=4 pad=0,10 h=32 r=full fill=$surface2", vec![Some(text(m, "t=cap weight=500 c=$fg auto=wh")), Some(icon("chevron-down", 14, "$muted"))])
    });
    let tools = node(
        "row n=Tools w=fill ai=center gap=4",
        vec![
            (a.has("attach") || a.get("attach").is_none()).then(|| "comp IconButton icon=paperclip size=44".to_string()),
            model,
            Some("row n=Fill w=fill h=1".into()),
            Some("comp IconButton icon=mic size=44".into()),
            Some("comp IconButton icon=arrow-up size=44 kind=primary".into()),
        ],
    );
    Ok(node(
        "col n=Composer w=fill gap=8 pad=14,10,10,14 r=2xl fill=$surface stroke=$border/1/in",
        vec![Some(text(a.first(&["_", "placeholder"]).unwrap_or(RU_COMPOSE), "t=body c=$muted")), Some(tools)],
    ))
}

fn question_card(a: &Args) -> Out {
    let options = list(Some(a.get("options").unwrap_or(RU_OPTIONS)), '|');
    let who = a.get("who").unwrap_or("Gora");
    let head = node(
        "row n=Who ai=center gap=8",
        vec![Some(format!("comp Avatar {} size=28", q(who))), Some(text(who, "t=label auto=wh")), a.get("time").map(|t| text(t, "t=cap auto=wh"))],
    );
    let buttons = options.iter().enumerate().map(|(i, o)| Some(format!("comp Button {} wide kind={}", q(o), if i == 0 { "primary" } else { "secondary" }))).collect();
    Ok(node(
        "col n=QuestionCard w=fill gap=12 pad=16 r=xl fill=$bg stroke=$border/1/in",
        vec![Some(head), Some(text(a.get("_").unwrap_or(RU_QUESTION), "t=body")), Some(node("col n=Options w=fill gap=8", buttons))],
    ))
}

// ---- states of a screen ----
fn empty_state(a: &Args) -> Out {
    let action = a.get("action");
    let art = node("row n=Art 72x72 jc=center ai=center r=full fill=$surface2", vec![Some(icon(a.get("icon").unwrap_or("inbox"), 32, "$muted"))]);
    Ok(node(
        "col n=EmptyState ai=center gap=8 pad=40,24 w=fill",
        vec![
            Some(art),
            Some(text(a.first(&["_", "title"]).unwrap_or(RU_EMPTY), "t=h ta=center")),
            a.get("text").map(|t| text(t, "t=sub ta=center")),
            action.map(|_| "row n=Gap h=8".to_string()),
            action.map(|x| format!("comp Button {}", q(x))),
        ],
    ))
}

const BANNERS: [(&str, (&str, &str, &str)); 4] = [
    ("info", ("$accentSoft", "info", "$accent")),
    ("warn", ("$warning/0.14", "alert", "$warning")),
    ("error", ("$danger/0.12", "alert-circle", "$danger")),
    ("offline", ("$surface2", "wifi-off", "$muted")),
];

fn banner(a: &Args) -> Out {
    let &(fill, ic, color) = pick("kind", &BANNERS, a.get("kind"), "info")?;
    let action = a.get("action");
    Ok(node(
        format!("row n=Banner ai=center gap=10 pad={} w=fill r=l fill={fill}", if action.is_some() { "0,14" } else { "10,14" }),
        vec![
            Some(icon(ic, 20, color)),
            Some(text(a.get("_").unwrap_or(""), "t=label w=fill")),
            action.map(|x| node("row n=Action h=44 minw=44 jc=end ai=center role=link", vec![Some(text(x, "t=label c=$accent auto=wh"))])),
        ],
    ))
}

fn skeleton(a: &Args) -> Out {
    let rows = dim(a.get("rows"), 4.0).min(12.0) as usize;
    let kind = a.get("kind").unwrap_or("list");
    let bone = |extra: &str| Some(format!("rect {extra} r=6 fill=$surface2"));
    let row = match kind {
        "list" => node(
            "row n=Row ai=center gap=12 w=fill",
            vec![Some("ellipse 40x40 fill=$surface2".into()), Some(node("col n=Lines gap=8 w=fill", vec![bone("h=12 w=fill"), bone("h=10 w=140")]))],
        ),
        "card" => node("col n=Card gap=10 w=fill", vec![Some("rect h=120 w=fill r=l fill=$surface2".into()), bone("h=12 w=fill"), bone("h=10 w=160")]),
        "text" => node("col n=Lines gap=8 w=fill", vec![bone("h=12 w=fill"), bone("h=12 w=fill"), bone("h=12 w=200")]),
        _ => return Err(bad("kind", kind, &["list", "card", "text"])),
    };
    Ok(node(
        format!("col n=Skeleton gap={} w=fill pad={}", if kind == "text" { 20 } else { 16 }, a.get("pad").unwrap_or("0,16")),
        vec![Some(row); rows],
    ))
}

// ---- the screen ----
fn screen(a: &Args) -> Out {
    let title = a.first(&["_", "title"]);
    let bar_items = a.first(&["tabs", "items"]);
    let pass = |keys: &[&str]| keys.iter().filter_map(|k| a.get(k).map(|v| format!("{k}={}", q(v)))).collect::<Vec<_>>().join(" ");
    let status = a.has("status").then(|| {
        let icons = node("row n=Icons ai=center gap=6", vec![Some(icon("signal", 16, "$fg")), Some(icon("wifi", 16, "$fg")), Some(icon("battery", 20, "$fg"))]);
        node("row n=StatusBar w=fill h=44 ai=center jc=between pad=0,28", vec![Some(text("9:41", "t=label c=$fg auto=wh")), Some(icons)])
    });
    let top = title.map(|t| format!("comp AppBar {}{} {}", q(t), if a.has("back") { " back" } else { "" }, pass(&["sub", "actions"])));
    let body = node(
        format!("col n=Body w=fill grow clip pad={} gap={}", a.get("pad").unwrap_or("0"), a.get("gap").unwrap_or("0")),
        vec![Some("@slot".into())],
    );
    let bar = bar_items.map(|t| format!("comp TabBar items={} {}", q(t), pass(&["active", "labels"])));
    let fab = a.get("fab").map(|f| format!("comp Fab icon={f} {}{}", pass(&["badge"]), if bar_items.is_some() { "" } else { " 318,748" }));
    Ok(node("col n=Screen 390x844 fill=$bg clip", vec![status, top, Some(body), bar, fab, Some("@abs".into())]))
}

pub(crate) struct Macro {
    pub reads: &'static [&'static str],
    pub build: fn(&Args) -> Out,
}

const LIST_ROW_READS: &[&str] = &["web", "_", "title", "sub", "meta", "value", "badge", "icon", "avatar", "chev", "switch", "kind", "line", "state", "disabled", "loading", "pressed", "selected", "focus", "error"];

/// The macro of a lower-case name.
pub(crate) fn macro_of(name: &str) -> Option<Macro> {
    let m = |reads: &'static [&'static str], build: fn(&Args) -> Out| Some(Macro { reads, build });
    match name {
        "button" => m(&["_", "label", "title", "kind", "size", "icon", "wide", "web", "state", "disabled", "loading", "pressed", "selected", "focus", "error"], button),
        "iconbutton" => m(&["icon", "kind", "size", "web", "state", "disabled", "loading", "pressed", "selected", "focus", "error"], icon_button),
        "input" => m(&["label", "value", "placeholder", "hint", "error", "icon", "trail", "web", "state", "disabled", "loading", "pressed", "selected", "focus", "error"], input),
        "search" => m(&["_", "placeholder", "value", "focus", "web"], search),
        "chip" => m(&["_", "label", "on", "icon", "count", "selected", "disabled", "web"], chip),
        "badge" => m(&["_", "label", "kind"], badge),
        "avatar" => m(&["_", "label", "text", "name", "size", "kind", "dot"], avatar),
        "divider" => m(&["inset"], divider),
        "statusdot" => m(&["_", "label", "kind"], status_dot),
        "listrow" => m(LIST_ROW_READS, list_row),
        "settingrow" => m(LIST_ROW_READS, setting_row),
        "sectionheader" => m(&["_", "title", "action", "count", "web"], section_header),
        "card" => m(&["kind"], card),
        "section" => m(&["_", "title"], section),
        "appbar" => m(&["_", "title", "sub", "back", "actions"], app_bar),
        "tabbar" => m(&["items", "tabs", "active", "labels"], tab_bar),
        "segmented" => m(&["items", "active", "hug", "web"], segmented),
        "tabs" => m(&["items", "active", "web"], tabs),
        "editor" => m(&["_", "placeholder", "value", "who", "tools", "action", "image", "files", "link", "count", "focus", "error", "web"], editor),
        "sheet" => m(&["_", "title"], sheet),
        "dialog" => m(&["_", "title", "text", "actions"], dialog),
        "fab" => m(&["icon", "badge"], fab),
        "toast" => m(&["_", "icon"], toast),
        "bubble" => m(&["_", "from", "time"], bubble),
        "toolstep" => m(&["_", "title", "sub", "state", "disabled", "loading", "error"], tool_step),
        "composer" => m(&["_", "placeholder", "model", "attach"], composer),
        "questioncard" => m(&["_", "who", "time", "options"], question_card),
        "emptystate" => m(&["_", "title", "icon", "text", "action"], empty_state),
        "banner" => m(&["_", "kind", "action"], banner),
        "skeleton" => m(&["rows", "kind", "pad"], skeleton),
        "screen" => m(&["_", "title", "sub", "back", "actions", "tabs", "items", "active", "labels", "fab", "badge", "status", "pad", "gap"], screen),
        _ => None,
    }
}
