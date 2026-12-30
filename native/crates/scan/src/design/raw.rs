//! `raw.ts`: literal colours, sizes and spacing written straight into styles and markup instead of tokens.
use super::context::ScanContext;
use super::css::{collect_decls, count_literals, is_css_path, prepare_text};
use super::facts::RawFact;
use super::files::FileKind;
use super::js;
use super::types::limits;
use crate::ast::{F, K, SourceFile};
use crate::jsre;
use std::collections::BTreeSet;

const MAX_LINES: usize = 20;
const TW_COLOR: [&str; 16] =
    ["bg", "text", "border", "fill", "stroke", "ring", "outline", "shadow", "from", "via", "to", "accent", "caret", "decoration", "divide", "placeholder"];

fn skip_file(path: &str) -> bool {
    jsre!(r"(^|\/)(tailwind\.config\.[a-z]+|(tokens?|theme|colors?|palette)\.(ts|js|mjs|cjs|mts|cts))$|\.stories\.[a-z]+$|\.(test|spec)\.[a-z]+$|(^|\/)__tests__\/")
        .is_match(path)
}

fn spacing_prop(prop: &str) -> bool {
    jsre!(r"^(margin|padding|inset|space)(-|$)|^(gap|row-gap|column-gap|top|right|bottom|left)$").is_match(prop)
}

/// Properties whose bare number in a React style object means pixels.
fn px_prop(prop: &str) -> bool {
    jsre!(r"^(font-size|width|height|min-width|max-width|min-height|max-height|size|block-size|inline-size|letter-spacing|text-indent|flex-basis|outline-offset|outline-width|border-width|border-(top|right|bottom|left)(-width)?|border(-[a-z]+)*-radius|top|right|bottom|left|inset(-[a-z]+)*|gap|row-gap|column-gap|padding(-[a-z]+)*|margin(-[a-z]+)*)$")
        .is_match(prop)
}

#[derive(Default)]
struct Tally {
    colors: u32,
    sizes: u32,
    spacing: u32,
    lines: BTreeSet<u32>,
}

#[derive(Clone, Copy)]
enum What {
    Colors,
    Sizes,
    Spacing,
}

impl Tally {
    fn add(&mut self, what: What, count: u32, line: u32) {
        if count == 0 {
            return;
        }
        let slot = match what {
            What::Colors => &mut self.colors,
            What::Sizes => &mut self.sizes,
            What::Spacing => &mut self.spacing,
        };
        *slot = slot.saturating_add(count);
        self.lines.insert(line);
    }

    /// One CSS declaration: colours, and pixels as spacing or sizes by property.
    fn add_decl(&mut self, prop: &str, value: &str, line: u32) {
        let found = count_literals(prop, value);
        self.add(What::Colors, found.colors, line);
        self.add(if spacing_prop(prop) { What::Spacing } else { What::Sizes }, found.pixels, line);
    }
}

pub fn scan_raw_values(ctx: &ScanContext) -> Vec<RawFact> {
    let mut found: Vec<RawFact> = Vec::new();
    for f in &ctx.files {
        if !matches!(f.kind, FileKind::Style | FileKind::Source) || skip_file(&f.path) {
            continue;
        }
        if ctx.expired() {
            ctx.truncate("The time budget ran out while counting raw values");
            break;
        }
        let Some(text) = ctx.text(&f.path) else { continue };
        let mut t = Tally::default();
        // (a) style files and <style> blocks
        if is_css_path(&f.path) || text.contains("<style") {
            let prepared = prepare_text(text, &f.path);
            let starts = js::line_starts(&prepared);
            for d in collect_decls(&f.path, &prepared) {
                if d.in_token && d.prop.starts_with("--") {
                    continue;
                }
                t.add_decl(&d.prop, &d.value, js::line_at(&starts, d.value_start));
            }
        }
        // (b) style objects, colour attributes and Tailwind arbitrary values
        if f.kind == FileKind::Source
            && let Some(sf) = ctx.source(&f.path)
        {
            scan_source(sf, &mut t);
        }
        if t.colors == 0 && t.sizes == 0 && t.spacing == 0 {
            continue;
        }
        found.push(RawFact { file: f.path.clone(), colors: t.colors, sizes: t.sizes, spacing: t.spacing, lines: t.lines.into_iter().take(MAX_LINES).collect() });
    }

    if found.len() > limits::RAW_VALUES {
        // keep the files with the most literals
        let total = |r: &RawFact| u64::from(r.colors) + u64::from(r.sizes) + u64::from(r.spacing);
        found.sort_by(|a, b| total(b).cmp(&total(a)).then_with(|| js::cmp_utf16(&a.file, &b.file)));
        found.truncate(limits::RAW_VALUES);
        ctx.truncate(&format!("Raw values: only the {} files with the most literals are listed", limits::RAW_VALUES));
    }
    found.sort_by(|a, b| js::cmp_utf16(&a.file, &b.file));
    found
}

/// String literals an expression can evaluate to (through ?:, &&, ||, ??).
fn strings(sf: &SourceFile, expr: u32, out: &mut Vec<u32>, depth: u32) {
    if depth > 6 {
        return;
    }
    match sf.kind(expr) {
        K::Paren | K::As | K::Satisfies => {
            if let Some(e) = sf.expr(expr) {
                strings(sf, e, out, depth + 1);
            }
        }
        K::Conditional => {
            for e in [sf.field(expr, F::Then), sf.field(expr, F::Else)].into_iter().flatten() {
                strings(sf, e, out, depth + 1);
            }
        }
        K::Binary => {
            for e in sf.children(expr).filter(|&c| matches!(sf.node(c).field, F::Left | F::Right)) {
                strings(sf, e, out, depth + 1);
            }
        }
        _ => out.push(expr),
    }
}

fn kebab(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    for c in name.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else {
            out.push(c);
        }
    }
    out
}

fn style_object(sf: &SourceFile, obj: u32, t: &mut Tally) {
    for p in sf.properties(obj) {
        if sf.kind(p) != K::PropAssign {
            continue;
        }
        let Some(name) = sf.name(p).filter(|&n| matches!(sf.kind(n), K::Ident | K::Str)) else { continue };
        let key = sf.text_of(name);
        if key.is_empty() || key.starts_with("--") {
            continue;
        }
        let prop = kebab(key);
        if prop.starts_with("--") {
            continue;
        }
        let Some(init) = sf.init(p) else { continue };
        let mut values = Vec::new();
        strings(sf, init, &mut values, 0);
        for v in values {
            let line = sf.line_of(v);
            if matches!(sf.kind(v), K::Str | K::NoSubTemplate) {
                t.add_decl(&prop, sf.text_of(v), line);
                continue;
            }
            let negated = sf.kind(v) == K::PrefixUnary && sf.node(v).op == "-";
            let Some(num) = (if negated { sf.expr(v) } else { Some(v) }) else { continue };
            if sf.kind(num) != K::Num || !px_prop(&prop) {
                continue;
            }
            let n = crate::js::js_number_str(sf.text_of(num));
            if n == 0.0 || (n == 1.0 && jsre!(r"^(border(-(top|right|bottom|left))?(-width)?|outline(-width)?)$").is_match(&prop)) {
                continue;
            }
            t.add(if spacing_prop(&prop) { What::Spacing } else { What::Sizes }, 1, line);
        }
    }
}

/// Tailwind arbitrary values: `hover:bg-[#fff]`, `-mt-[7px]`; underscores stand for spaces.
fn tailwind(text: &str, start_line: u32, t: &mut Tally) {
    let re = jsre!(r#"(?:^|[\s:!'"`])-?([a-z]+(?:-[a-z]+)*)-\[([^\]\s]+)\]"#);
    let (mut counted, mut newlines) = (0, 0);
    for m in re.captures_iter(text) {
        let (Some(all), Some(util), Some(value)) = (m.get(0), m.get(1), m.get(2)) else { continue };
        newlines += text.as_bytes()[counted..all.start()].iter().filter(|&&b| b == b'\n').count() as u32;
        counted = all.start();
        let line = start_line + newlines;
        let util = util.as_str();
        let value = value.as_str().replace('_', " ");
        if TW_COLOR.contains(&util) {
            t.add(What::Colors, count_literals("color", &value).colors, line);
        }
        if jsre!(r"^(p[xytrblse]?|m[xytrblse]?|gap(-[xy])?|space-[xy]|inset(-[xy])?|top|right|bottom|left|start|end|scroll-[mp][xytrblse]?)$").is_match(util) {
            t.add(What::Spacing, count_literals("padding", &value).pixels, line);
        } else if jsre!(r"^(w|h|min-w|max-w|min-h|max-h|size|text|leading|tracking|basis|indent|blur|outline|ring|border(-[trblxyse])?|rounded(-[a-z]{1,2})?)$").is_match(util) {
            let as_prop = if util.starts_with("border") || util == "outline" || util == "ring" { "border" } else { "width" };
            t.add(What::Sizes, count_literals(as_prop, &value).pixels, line);
        }
    }
}

fn jsx_attribute(sf: &SourceFile, n: u32, t: &mut Tally) {
    let (Some(name), Some(init)) = (sf.name_ident(n).filter(|x| !x.contains(':')), sf.init(n)) else { return };
    let container = sf.kind(init) == K::Jsx && sf.get_text(init).starts_with('{');
    if name == "style" && container && sf.expr(init).is_some() {
        let mut values = Vec::new();
        if let Some(e) = sf.expr(init) {
            strings(sf, e, &mut values, 0);
        }
        for v in values {
            if sf.kind(v) == K::Object {
                style_object(sf, v, t);
            }
        }
    } else if jsre!(r"color$|^(fill|stroke|background)$", "i").is_match(name) {
        let lit = if container { sf.expr(init) } else { Some(init) }.filter(|&l| sf.kind(l) == K::Str);
        if let Some(lit) = lit {
            let hex = sf.text_of(lit).strip_prefix('#').is_some_and(|h| matches!(h.len(), 3 | 4 | 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()));
            if hex {
                t.add(What::Colors, 1, sf.line_of(lit));
            }
        }
    }
}

fn scan_source(sf: &SourceFile, t: &mut Tally) {
    sf.walk(0, &mut |n| match sf.kind(n) {
        K::Jsx if sf.node(n).field == F::Property && sf.name(n).is_some() => jsx_attribute(sf, n, t),
        K::Str | K::NoSubTemplate if sf.text_of(n).contains("-[") => tailwind(sf.text_of(n), sf.line_of(n), t),
        K::Template => {
            if sf.text_of(n).contains("-[") {
                tailwind(sf.text_of(n), sf.line_of(n), t);
            }
            for span in sf.fields(n, F::Element) {
                if !sf.text_of(span).contains("-[") {
                    continue;
                }
                // the literal after an expression starts at its closing brace
                let after = sf.expr(span).map_or(sf.node(span).start, |e| sf.node(e).end);
                let brace = sf.source().get(after as usize..).and_then(|s| s.find('}')).map_or(after, |i| after + i as u32);
                tailwind(sf.text_of(span), sf.line_at(brace), t);
            }
        }
        _ => {}
    });
}
