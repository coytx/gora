//! `tokens.ts`: CSS custom properties of token scopes and the static literals of a Tailwind theme, one `ScanToken` per
//! (name, app) with the light, dark and default values merged.
use super::colors::parse_color;
use super::context::ScanContext;
use super::css::{collect_decls, is_css_path, prepare_text};
use super::files::{FileKind, ScanFile};
use super::js;
use super::types::{ScanToken, TokenValues, Where, limits, scan_id};
use crate::ast::{K, ScriptKind, SourceFile, parse};
use crate::jsre;
use std::collections::HashMap;

struct Acc {
    name: String,
    app: String,
    light: Option<String>,
    dark: Option<String>,
    def: Option<String>,
    def_source: Option<Where>,
    first_source: Option<Where>,
    kind: &'static str,
}

#[derive(Default)]
struct Accs {
    list: Vec<Acc>,
    index: HashMap<(String, String), usize>,
}

impl Accs {
    fn upsert(&mut self, name: &str, app: &str, kind: &'static str) -> &mut Acc {
        let at = *self.index.entry((name.to_owned(), app.to_owned())).or_insert_with(|| {
            self.list.push(Acc { name: name.to_owned(), app: app.to_owned(), light: None, dark: None, def: None, def_source: None, first_source: None, kind });
            self.list.len() - 1
        });
        &mut self.list[at]
    }
}

fn clean(v: &str) -> String {
    let squashed = js::squash_spaces(js::trim(v));
    js::trim(&js::take(&squashed, limits::VALUE)).to_owned()
}

/// The kind of a CSS custom property from its name first, then its values.
fn css_kind(name: &str, values: &[String]) -> &'static str {
    if name.starts_with("--radius") {
        return "radius";
    }
    if ["--spacing", "--space-", "--gutter", "--gap"].iter().any(|p| name.starts_with(p)) {
        return "space";
    }
    if name.starts_with("--color-") {
        return "color";
    }
    if name.starts_with("--font-") {
        return if jsre!(r"^--font-(size|weight|leading|line|style|feature|variation|stretch)").is_match(name) { "other" } else { "font" };
    }
    let not_color = jsre!(r"(radius|space|spacing|gap|gutter|size|width|height|font|text|shadow|duration|ease|z-|leading|tracking|opacity|blur|breakpoint|container)")
        .is_match(name);
    if values.iter().any(|v| parse_color(v, false).is_some() || (!not_color && parse_color(v, true).is_some())) {
        return "color";
    }
    let stack = jsre!(r#"(^|,)\s*("[^"]+"|'[^']+'|serif|sans-serif|monospace|system-ui|ui-sans-serif|ui-serif|ui-monospace|cursive|fantasy)\s*(,|$)"#, "i");
    if !name.starts_with("--text-") && values.iter().any(|v| stack.is_match(v) && !v.starts_with("var(")) {
        return "font";
    }
    "other"
}

/// `{` .. matching `}` of `@media (prefers-color-scheme: light)` blocks.
fn light_media_ranges(text: &str) -> Vec<(usize, usize)> {
    let re = jsre!(r"@media[^{;]*prefers-color-scheme\s*:\s*light[^{;]*\{", "i");
    let mut out = Vec::new();
    let mut from = 0;
    while out.len() < 50 {
        let Some(m) = re.find_at(text, from) else { break };
        let open = m.end() - 1;
        let mut depth = 0i64;
        let mut end = text.len();
        for (i, c) in text.bytes().enumerate().skip(open) {
            if c == b'{' {
                depth += 1;
            } else if c == b'}' {
                depth -= 1;
                if depth == 0 {
                    end = i;
                    break;
                }
            }
        }
        out.push((open, end));
        from = open + 1;
    }
    out
}

pub fn extract_tokens(ctx: &ScanContext) -> Vec<ScanToken> {
    let mut accs = Accs::default();
    let mut stopped = false;
    let mut expired = || {
        if !stopped && ctx.expired() {
            stopped = true;
            ctx.truncate("The time budget ran out while reading design tokens: some tokens may be missing");
        }
        stopped
    };

    let light_selector = jsre!(r#"\.light\b|data-(?:theme|mode|color-scheme)\s*=\s*["']?light"#, "i");
    let not_dark = jsre!(r":not\([^)]*dark", "i");
    let mut css_values: HashMap<(String, String), Vec<String>> = HashMap::new();
    for f in &ctx.files {
        if f.kind != FileKind::Style || !is_css_path(&f.path) {
            continue;
        }
        if expired() {
            break;
        }
        let Some(raw) = ctx.text(&f.path) else { continue };
        let text = prepare_text(raw, &f.path);
        let starts = js::line_starts(&text);
        let light = light_media_ranges(&text);
        let app = ctx.app_of(&f.path).map_or("", |a| a.id.as_str());
        for d in collect_decls(&f.path, &text) {
            if !d.in_token || d.inline || !d.prop.starts_with("--") || d.prop.starts_with("--tw") || d.prop.starts_with("--radix") || d.prop.len() > limits::NAME {
                continue;
            }
            let value = clean(&d.value);
            if value.is_empty() {
                continue;
            }
            let sel = d.selector.as_deref().unwrap_or("");
            let dark = d.dark && !not_dark.is_match(sel);
            let is_light = !dark && (light_selector.is_match(sel) || light.iter().any(|&(a, b)| d.value_start > a && d.value_start < b));
            let at = Where { file: f.path.clone(), line: Some(js::line_at(&starts, d.value_start)) };
            let a = accs.upsert(&d.prop, app, "other");
            let slot = if dark { &mut a.dark } else if is_light { &mut a.light } else { &mut a.def };
            if slot.is_none() {
                *slot = Some(value.clone());
                if !dark && !is_light {
                    a.def_source = Some(at.clone());
                }
            }
            a.first_source.get_or_insert(at);
            css_values.entry((d.prop.clone(), app.to_owned())).or_default().push(value);
        }
    }
    for a in &mut accs.list {
        let values = css_values.get(&(a.name.clone(), a.app.clone())).map_or(&[][..], Vec::as_slice);
        a.kind = css_kind(&a.name, values);
    }

    for f in &ctx.files {
        if f.kind != FileKind::Config || !jsre!(r"^tailwind\.config\.(ts|js|mjs|cjs)$").is_match(js::base_of(&f.path)) {
            continue;
        }
        if expired() {
            break;
        }
        read_tailwind_config(ctx, f, &mut accs);
    }

    let mut tokens: Vec<ScanToken> = accs
        .list
        .into_iter()
        .filter_map(|a| {
            let source = a.def_source.or(a.first_source)?;
            if a.def.is_none() && a.light.is_none() && a.dark.is_none() {
                return None;
            }
            Some(ScanToken {
                id: scan_id("token", &[&a.name, &a.app]),
                name: a.name,
                values: TokenValues { light: a.light, dark: a.dark, default: a.def },
                source,
                kind: Some(a.kind.to_owned()),
            })
        })
        .collect();
    tokens.sort_by(|x, y| js::cmp_utf16(&x.name, &y.name).then_with(|| js::cmp_utf16(&x.source.file, &y.source.file)));
    if tokens.len() > limits::TOKENS {
        tokens.truncate(limits::TOKENS);
        ctx.truncate(&format!("More than {} design tokens: only the first {} are listed", limits::TOKENS, limits::TOKENS));
    }
    tokens
}

// ---- Tailwind config ----
const GROUPS: [(&str, &str); 5] = [("colors", "color"), ("spacing", "space"), ("borderRadius", "radius"), ("fontFamily", "font"), ("fontSize", "other")];

struct Config<'a> {
    sf: &'a SourceFile,
    /// Top level `const name = init`, the last declaration wins.
    vars: HashMap<&'a str, Option<u32>>,
    file: &'a str,
    app: &'a str,
}

impl<'a> Config<'a> {
    fn unwrap(&self, node: Option<u32>) -> Option<u32> {
        let sf = self.sf;
        let mut n = node;
        for _ in 0..10 {
            let at = n?;
            match sf.kind(at) {
                K::Paren | K::As | K::TypeAssert | K::NonNull | K::Satisfies => n = sf.expr(at),
                K::Ident => n = self.vars.get(sf.text_of(at)).copied().flatten(),
                _ => return n,
            }
        }
        None
    }

    fn key_of(&self, p: u32) -> Option<&'a str> {
        let sf = self.sf;
        if sf.kind(p) != K::PropAssign {
            return None;
        }
        sf.prop_key(sf.name(p)?)
    }

    /// The last property `name` whose value is an object.
    fn object_prop(&self, obj: u32, name: &str) -> Option<u32> {
        self.sf
            .properties(obj)
            .filter(|&p| self.key_of(p) == Some(name))
            .filter_map(|p| self.unwrap(self.sf.init(p)).filter(|&v| self.sf.kind(v) == K::Object))
            .last()
    }

    fn lit(&self, node: Option<u32>) -> Option<&'a str> {
        let v = self.unwrap(node)?;
        matches!(self.sf.kind(v), K::Str | K::NoSubTemplate | K::Num).then(|| self.sf.text_of(v))
    }

    fn emit(&self, accs: &mut Accs, name: &str, value: Option<&str>, node: u32, group: (&str, &'static str)) {
        let Some(value) = value.filter(|_| js::len(name) <= limits::NAME) else { return };
        let v = clean(value);
        if v.is_empty() {
            return;
        }
        let kind = if group.0 != "colors" { group.1 } else if parse_color(&v, false).is_some() { "color" } else { "other" };
        let at = Where { file: self.file.to_owned(), line: Some(self.sf.line_of(node)) };
        let a = accs.upsert(name, self.app, kind);
        if a.def.is_none() {
            a.def = Some(v);
            a.def_source = Some(at.clone());
        }
        a.first_source.get_or_insert(at);
    }

    fn flatten(&self, accs: &mut Accs, node: Option<u32>, path: &str, group: (&str, &'static str), depth: u32) {
        let Some(v) = self.unwrap(node).filter(|_| depth <= 6) else { return };
        let sf = self.sf;
        // names longer than the limit are never emitted
        if js::len(path) > limits::NAME * 4 {
            return;
        }
        match sf.kind(v) {
            K::Object => {
                if group.0 == "fontFamily" && depth > 0 {
                    return;
                }
                for p in sf.properties(v) {
                    let Some(k) = self.key_of(p) else { continue };
                    let child = if k == "DEFAULT" { path.to_owned() } else { format!("{path}.{k}") };
                    self.flatten(accs, sf.init(p), &child, group, depth + 1);
                }
            }
            K::Array => {
                if group.0 == "fontFamily" {
                    let parts: Option<Vec<&str>> = sf.elements(v).map(|e| self.lit(Some(e))).collect();
                    if let Some(parts) = parts.filter(|p| !p.is_empty()) {
                        self.emit(accs, path, Some(&parts.join(", ")), v, group);
                    }
                } else if group.0 == "fontSize"
                    && let Some(first) = sf.elements(v).next()
                {
                    self.emit(accs, path, self.lit(Some(first)), first, group);
                }
            }
            _ => {
                if let Some(s) = self.lit(Some(v)) {
                    self.emit(accs, path, Some(s), v, group);
                }
            }
        }
    }
}

fn read_tailwind_config(ctx: &ScanContext, f: &ScanFile, accs: &mut Accs) {
    let Some(text) = ctx.text(&f.path) else { return };
    let kind = if jsre!(r"\.(js|mjs|cjs)$").is_match(&f.path) { ScriptKind::Js } else { ScriptKind::Ts };
    let sf = match parse(text.to_owned(), kind) {
        Ok(sf) => sf,
        Err(e) => return ctx.warn(&format!("Could not read the Tailwind config {}: {e}", f.path)),
    };
    let mut vars = HashMap::new();
    for st in sf.statements(0) {
        if sf.kind(st) != K::VarStmt {
            continue;
        }
        for d in super::syntax::declarations(&sf, st) {
            if let Some(name) = sf.name_ident(d) {
                vars.insert(name, sf.init(d));
            }
        }
    }
    let config = Config { sf: &sf, vars, file: &f.path, app: ctx.app_of(&f.path).map_or("", |a| a.id.as_str()) };
    let root = sf.statements(0).find_map(|st| {
        let expr = match sf.kind(st) {
            K::ExportAssign => sf.expr(st),
            K::ExprStmt => {
                let e = sf.expr(st)?;
                let assigns = sf.kind(e) == K::Binary && sf.node(e).op == "=" && sf.field(e, crate::ast::F::Left).is_some_and(|l| sf.get_text(l) == "module.exports");
                if assigns { sf.field(e, crate::ast::F::Right) } else { None }
            }
            _ => None,
        };
        config.unwrap(expr).filter(|&n| sf.kind(n) == K::Object)
    });
    let Some(theme) = root.and_then(|r| config.object_prop(r, "theme")) else { return };
    let extend = config.object_prop(theme, "extend");
    for group in GROUPS {
        if let Some(direct) = config.object_prop(theme, group.0) {
            config.flatten(accs, Some(direct), &format!("theme.{}", group.0), group, 0);
        }
        if let Some(ext) = extend.and_then(|e| config.object_prop(e, group.0)) {
            config.flatten(accs, Some(ext), &format!("theme.extend.{}", group.0), group, 0);
        }
    }
}
