//! CSS declarations (the output of the one board renderer) to Tailwind classes, deterministic and pure.
use gora_canvas::js;

#[derive(Clone, Copy, Debug, Default)]
pub struct TokenHints<'a> {
    /// Token class names (`surface` for `--color-surface`) of the node's solid fill and of its text colour.
    pub bg: Option<&'a str>,
    pub text: Option<&'a str>,
}

/// The declarations that place a node inside its parent: they belong to the use of an element, not to the element itself.
pub const PLACEMENT_PROPS: &[&str] = &[
    "position", "left", "right", "top", "bottom", "width", "height", "min-width", "max-width", "min-height", "max-height", "flex", "align-self", "justify-self", "grid-column", "grid-row",
    "transform", "transform-origin", "opacity", "mix-blend-mode",
];

/// A value in the square brackets of a class: spaces are underscores, a real underscore is escaped, quotes are single.
pub fn arb(v: &str) -> String {
    let mut out = String::with_capacity(v.len());
    let mut in_space = false;
    for c in js::trim(v).chars() {
        // backslashes are dropped before the runs of spaces are joined
        if c == '\\' {
            continue;
        }
        if js::is_space(c) {
            if !in_space {
                out.push('_');
            }
            in_space = true;
            continue;
        }
        in_space = false;
        match c {
            '"' => out.push('\''),
            '_' => out.push_str("\\_"),
            c => out.push(c),
        }
    }
    out
}

fn is_zero(v: &str) -> bool {
    v == "0" || v == "0px"
}

/// `s.split(/\s+/)` of a trimmed string.
fn words(s: &str) -> Vec<&str> {
    if s.is_empty() { vec![""] } else { s.split(js::is_space).filter(|w| !w.is_empty()).collect() }
}

/// `linear-gradient(C,C)` with one colour twice: the colour.
fn solid_of(v: &str) -> Option<&str> {
    let inner = v.strip_prefix("linear-gradient(")?.strip_suffix(')')?;
    let half = inner.len().checked_sub(1)? / 2;
    let (first, rest) = (inner.get(..half)?, inner.get(half..)?);
    if rest.strip_prefix(',') != Some(first) {
        return None;
    }
    let hex = first.strip_prefix('#').is_some_and(|d| (6..=8).contains(&d.len()) && d.bytes().all(|b| b.is_ascii_hexdigit()));
    let call = first
        .strip_prefix("rgba(")
        .or_else(|| first.strip_prefix("rgb("))
        .and_then(|r| r.strip_suffix(')'))
        .is_some_and(|a| !a.is_empty() && a.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'.' | b',' | b' ')));
    (hex || call).then_some(first)
}

fn size(prefix: &str, v: &str) -> String {
    let short = prefix == "w" || prefix == "h";
    match v {
        "fit-content" if short => format!("{prefix}-fit"),
        "fit-content" => {
            let prop = match prefix {
                "min-w" => "min-width",
                "max-w" => "max-width",
                "min-h" => "min-height",
                _ => "max-height",
            };
            format!("[{prop}:fit-content]")
        }
        "max-content" if short => format!("{prefix}-max"),
        "auto" if short => format!("{prefix}-auto"),
        "0" if prefix == "min-w" || prefix == "min-h" => format!("{prefix}-0"),
        _ => format!("{prefix}-[{}]", arb(v)),
    }
}

fn pad(v: &str, out: &mut Vec<String>) {
    let p = words(js::trim(v));
    let &[t, r, b, l] = p.as_slice() else { return out.push(format!("p-[{}]", arb(v))) };
    if p.iter().all(|x| is_zero(x)) {
        return;
    }
    if t == r && r == b && b == l {
        return out.push(format!("p-[{}]", arb(t)));
    }
    let sides: &[(&str, &str)] = if t == b && l == r { &[("px", l), ("py", t)] } else { &[("pt", t), ("pr", r), ("pb", b), ("pl", l)] };
    out.extend(sides.iter().filter(|(_, v)| !is_zero(v)).map(|(k, v)| format!("{k}-[{}]", arb(v))));
}

fn gap(v: &str, out: &mut Vec<String>) {
    let p = words(js::trim(v));
    let &[row, col] = p.as_slice() else { return out.push(format!("gap-[{}]", arb(v))) };
    if is_zero(row) && is_zero(col) {
        return;
    }
    if row == col {
        return out.push(format!("gap-[{}]", arb(row)));
    }
    out.extend([("gap-y", row), ("gap-x", col)].iter().filter(|(_, v)| !is_zero(v)).map(|(k, v)| format!("{k}-[{}]", arb(v))));
}

/// One declaration as classes.
pub fn class_of(prop: &str, v: &str, hints: TokenHints<'_>) -> Vec<String> {
    let mut out = Vec::new();
    push_classes(prop, v, hints, &mut out);
    out
}

fn push_classes(prop: &str, v: &str, hints: TokenHints<'_>, out: &mut Vec<String>) {
    let value = js::trim(v);
    let fixed = |s: &str| Some(s.to_string());
    let keyword: Option<String> = match (prop, value) {
        ("position", "relative" | "absolute") => fixed(value),
        ("display", "flex") => fixed("flex"),
        ("display", "grid") => fixed("grid"),
        ("display", "none") => fixed("hidden"),
        ("box-sizing", "border-box") => fixed("box-border"),
        ("flex-direction", "column") => fixed("flex-col"),
        ("flex-direction", "row") => fixed("flex-row"),
        ("justify-content", "flex-start") => fixed("justify-start"),
        ("justify-content", "center") => fixed("justify-center"),
        ("justify-content", "flex-end") => fixed("justify-end"),
        ("justify-content", "space-between") => fixed("justify-between"),
        ("align-items", "flex-start") => fixed("items-start"),
        ("align-items", "center") => fixed("items-center"),
        ("align-items", "flex-end") => fixed("items-end"),
        ("align-items", "baseline") => fixed("items-baseline"),
        ("align-items", "stretch") => fixed("items-stretch"),
        ("align-content", "flex-start") => fixed("content-start"),
        ("align-content", "space-between") => fixed("content-between"),
        ("align-self", "stretch") => fixed("self-stretch"),
        ("align-self", "flex-start") => fixed("self-start"),
        ("align-self", "center") => fixed("self-center"),
        ("align-self", "flex-end") => fixed("self-end"),
        ("justify-self", "stretch") => fixed("justify-self-stretch"),
        ("flex", "1 1 0px") => fixed("flex-1"),
        ("flex", "0 0 auto") => fixed("flex-none"),
        ("overflow", "hidden") => fixed("overflow-hidden"),
        ("text-align", "left" | "right" | "center" | "justify") => Some(format!("text-{value}")),
        ("text-transform", "uppercase" | "lowercase" | "capitalize") => fixed(value),
        ("text-decoration", "underline" | "line-through") => fixed(value),
        _ => None,
    };
    if let Some(k) = keyword {
        return out.push(k);
    }
    let class = match prop {
        "display" | "position" | "justify-content" | "align-items" | "align-content" | "align-self" | "justify-self" | "overflow" | "text-align" | "text-transform" | "text-decoration" => {
            format!("[{prop}:{}]", arb(value))
        }
        "box-sizing" | "flex-direction" => format!("[{prop}:{value}]"),
        "flex-wrap" => return out.extend((value == "wrap").then(|| "flex-wrap".to_string())),
        "font-style" => return out.extend((value == "italic").then(|| "italic".to_string())),
        "gap" => return gap(value, out),
        "padding" => return pad(value, out),
        "width" => size("w", value),
        "height" => size("h", value),
        "min-width" => size("min-w", value),
        "max-width" => size("max-w", value),
        "min-height" => size("min-h", value),
        "max-height" => size("max-h", value),
        "flex" | "left" | "right" | "top" | "bottom" | "opacity" => format!("{prop}-[{}]", arb(value)),
        "border-radius" => {
            let parts = words(value);
            let first = parts.first().copied().unwrap_or("");
            let same = parts.iter().all(|x| *x == first);
            if same && is_zero(first) {
                return;
            }
            format!("rounded-[{}]", arb(if same { first } else { value }))
        }
        "background" => match solid_of(value) {
            Some(color) => hints.bg.map_or_else(|| format!("bg-[{}]", arb(color)), |t| format!("bg-{t}")),
            None => format!("[background:{}]", arb(value)),
        },
        "color" => hints.text.map_or_else(|| format!("text-[{}]", arb(value)), |t| format!("text-{t}")),
        "font-size" => format!("text-[{}]", arb(value)),
        "font-weight" => format!("font-[{}]", arb(value)),
        "line-height" => format!("leading-[{}]", arb(value)),
        "letter-spacing" => format!("tracking-[{}]", arb(value)),
        _ => format!("[{prop}:{}]", arb(value)),
    };
    out.push(class);
}

/// All declarations of a node as a class string in the renderer's own order (which puts layout first), without repeats.
pub fn classes_of<'a>(style: impl IntoIterator<Item = (&'a str, &'a str)>, hints: TokenHints<'_>, skip: impl Fn(&str) -> bool) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut one = Vec::new();
    for (prop, v) in style {
        if skip(prop) {
            continue;
        }
        push_classes(prop, v, hints, &mut one);
        for c in one.drain(..) {
            if !out.contains(&c) {
                out.push(c);
            }
        }
    }
    out.join(" ")
}
