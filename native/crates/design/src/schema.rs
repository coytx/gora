//! The zod schemas of `shared/design.ts`.
use crate::js;
use crate::keys::{self, is_word};
use crate::zod::{Cx, Field, NumCheck, Refine, Schema, Seg, StrCheck, opt, req};
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub mod limits {
    pub const SCREENS: usize = 400;
    pub const COMPONENTS: usize = 300;
    pub const TOKENS: usize = 600;
    pub const JOURNEYS: usize = 100;
    pub const BRAND_HISTORY: usize = 5;
    pub const FILE_BYTES: usize = 64 * 1024;
    pub const REGIONS: usize = 30;
    pub const STATES: usize = 16;
    pub const DATA: usize = 30;
    pub const ACTIONS: usize = 60;
    pub const STEPS: usize = 60;
    pub const USES: usize = 40;
    pub const VARIANTS: usize = 20;
    pub const PROHIBITIONS: usize = 20;
    pub const RULES: usize = 40;
    pub const TYPE_SCALE: usize = 16;
    pub const RADII: usize = 12;
    pub const APPS: usize = 8;
    pub const OVERRIDES: usize = 8;
    pub const SLUG: usize = 48;
    pub const TEXT: usize = 240;
    pub const LONG: usize = 400;
    pub const CLAIM_TTL_MS: i64 = 6 * 3_600_000;
}

pub const SCREEN_STATES: [&str; 5] = ["ready", "loading", "empty", "error", "edge"];
pub const PALETTE_KEYS: [&str; 6] = ["bg", "surface", "fg", "muted", "border", "accent"];
pub const SEVERITIES: [&str; 4] = ["block", "warn", "hint", "off"];
const TOKEN_TYPES: [&str; 8] = ["color", "font", "size", "spacing", "radius", "shadow", "duration", "other"];
const COLOR_ROLES: [&str; 11] = ["background", "surface", "text", "text-muted", "accent", "accent-text", "border", "success", "warning", "danger", "info"];
const TOKEN_LAYERS: [&str; 4] = ["identity", "structure", "default", "slot"];
const RULE_CHECKS: [&str; 4] = ["raw-color", "raw-size", "raw-spacing", "raw-radius"];
const BASED_ON: [&str; 3] = ["new", "extracted", "owner-reference"];
const APP_KINDS: [&str; 3] = ["web", "mobile", "desktop"];
const ACTION_KINDS: [&str; 3] = ["navigate", "mutate", "local"];

pub struct Check {
    pub id: &'static str,
    /// "all", "1", "2" or "3".
    pub stage: &'static str,
    pub severity: &'static str,
    pub title: &'static str,
}

const fn check(id: &'static str, stage: &'static str, severity: &'static str, title: &'static str) -> Check {
    Check { id, stage, severity, title }
}

/// `DESIGN_CHECKS`, in order.
pub const CHECKS: &[Check] = &[
    check("links.dangling", "all", "block", "Every reference points at an existing node"),
    check("brand.contrast", "1", "block", "Text on background contrast is at least 4.5 in both themes"),
    check("brand.accent", "1", "warn", "One accent colour and a limited number of type sizes"),
    check("brand.tokens", "1", "warn", "Token declarations match their layer and the roles contrast needs exist"),
    check("brand.rationale", "1", "block", "The brand says why it follows from this product and names a detail only this project has"),
    check("brand.complete", "1", "block", "The brand has a palette, fonts and 3-5 observable rules"),
    check("brand.effects", "1", "warn", "No gradient or glow tokens"),
    check("brand.accent-default", "1", "block", "The accent is not the default indigo or violet, unless the project is"),
    check("brand.generic", "1", "warn", "No default font stack or grey-plus-one-blue palette without a reason tied to the project"),
    check("brand.rationale-quality", "1", "warn", "The rationale is specific: sources named, basedOn stated, no generic phrases"),
    check("brand.ignores-scan", "1", "warn", "A brand does not ignore the colours and fonts found in the project's code without saying why"),
    check("component.states", "1", "warn", "Components describe focus and disabled"),
    check("screen.states", "2", "block", "A screen has ready (populated), loading, empty, error and edge, or a stated reason why not"),
    check("action.binding", "2", "block", "Every action is bound to a request or marked local with a reason"),
    check("action.outcomes", "2", "block", "A changing action describes success and error"),
    check("screen.state-quality", "2", "warn", "Empty and error states say something useful (an error: what, why, what to do, input kept)"),
    check("screen.reachable", "2", "warn", "Every screen is reachable"),
    check("journey.success", "2", "warn", "A journey has a successful end"),
    check("binding.exists", "3", "block", "A bound request exists in code or in the approved server plan"),
    check("code.raw-values", "3", "block", "Colours, sizes and spacing in code only through tokens"),
    check("code.unplanned-calls", "3", "block", "A screen calls no request that is not in its schema"),
    check("css.token-drift", "3", "warn", "CSS tokens match the brand: none undeclared, none drifted"),
    check("codegen.acceptance", "3", "block", "The built screen matches its frame: at most 1.5% of the pixels and 4 px per box"),
    check("shots.coverage", "3", "warn", "A screenshot of every state in the declared windows"),
    check("lint.emoji-icon", "3", "block", "No emoji used as an interface icon"),
    check("lint.raw-hex", "3", "warn", "No raw hex colours outside token declarations"),
    check("lint.external-image", "3", "warn", "No placeholder images from external hosts"),
    check("lint.caps-tracking", "3", "warn", "ALL CAPS text has letter-spacing"),
    check("lint.invented-metric", "3", "warn", "No invented figures or claims without a source"),
    check("lint.placeholder-text", "3", "warn", "No lorem ipsum or placeholder copy"),
    check("lint.accent-overuse", "3", "warn", "The accent colour is used at most twice per screen"),
    check("lint.img-alt", "3", "hint", "Images carry an alt text"),
];

pub fn checks() -> impl Iterator<Item = &'static Check> {
    CHECKS.iter()
}

pub fn title_of(id: &str) -> &'static str {
    checks().find(|c| c.id == id).map_or("", |c| c.title)
}

/// The manifest's override, else the default.
pub fn effective_severity<'a>(id: &str, manifest: Option<&'a Value>) -> &'a str {
    manifest
        .and_then(|m| m.get("checks"))
        .and_then(|c| c.get(id))
        .and_then(Value::as_str)
        .unwrap_or_else(|| checks().find(|c| c.id == id).map_or("off", |c| c.severity))
}

static CHECK_IDS: LazyLock<Vec<&'static str>> = LazyLock::new(|| checks().map(|c| c.id).collect());

// ---- shared pieces ----
fn s(trim: bool, checks: Vec<StrCheck>) -> Schema {
    Schema::Str { trim, checks }
}
/// `str(max)`: trimmed, not empty.
fn str_(max: usize) -> Schema {
    s(true, vec![StrCheck::Min(1), StrCheck::Max(max)])
}
/// `text(max)`: trimmed.
fn text(max: usize) -> Schema {
    s(true, vec![StrCheck::Max(max)])
}
fn slug() -> Schema {
    s(true, vec![StrCheck::Min(1), StrCheck::Max(limits::SLUG), StrCheck::Test(is_word, "lowercase letters, digits and hyphens")])
}
fn enum_(values: &'static [&'static str]) -> Schema {
    Schema::Enum(values)
}
fn list(item: Schema, max: usize) -> Schema {
    Schema::Array { item: Box::new(item), min: None, max: Some(max) }
}
fn strict(fields: Vec<Field>) -> Schema {
    Schema::Object { fields, strict: true, refine: None }
}
fn refined(fields: Vec<Field>, refine: Refine) -> Schema {
    Schema::Object { fields, strict: true, refine: Some(refine) }
}
fn num(checks: Vec<NumCheck>) -> Schema {
    Schema::Num(checks)
}

fn key_ref(test: fn(&str) -> bool, message: &'static str) -> Schema {
    s(true, vec![StrCheck::Max(400), StrCheck::Test(test, message)])
}
macro_rules! key_ref {
    ($name:ident, $kinds:pat, $message:literal) => {
        fn $name() -> Schema {
            key_ref(|s| matches!(keys::kind_of(s), Some($kinds)), $message)
        }
    };
}
key_ref!(token_ref, "token", "expected a token key like token:color.accent");
key_ref!(component_ref, "component", "expected a component key like component:button");
key_ref!(screen_ref, "screen", "expected a screen key like screen:web/orders.list");
key_ref!(journey_ref, "journey", "expected a journey key like journey:checkout");
key_ref!(endpoint_ref, "endpoint", "expected an endpoint key like endpoint:GET /api/orders");
key_ref!(process_ref, "process", "expected a process key like process:cancel-order");
key_ref!(uses_ref, "token" | "component", "expected a token: or component: key");
key_ref!(step_ref, "screen" | "action", "expected a screen: or screen:...@action key");

fn str_of<'a>(o: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn list_of<'a>(o: &'a Map<String, Value>, k: &str) -> &'a [Value] {
    o.get(k).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

fn unique_ids(o: &Map<String, Value>, field: &str, what: &str, cx: &mut Cx) {
    let mut seen = HashSet::new();
    for (i, it) in list_of(o, field).iter().enumerate() {
        let id = it.get("id").and_then(Value::as_str).unwrap_or("");
        if !seen.insert(id) {
            // the path lacks the field's name, as in the TypeScript
            cx.add_at(&[Seg::Index(i), Seg::Key("id".into())], format!("duplicate {what} id \"{id}\""));
        }
    }
}

fn state_schema() -> Schema {
    strict(vec![req("id", slug()), opt("note", text(limits::TEXT)), opt("notNeeded", text(limits::TEXT)), opt("by", Schema::LiteralStr("canvas"))])
}
fn source_schema() -> Schema {
    strict(vec![req("file", str_(500))])
}

// ---- brand ----
fn is_hex(s: &str) -> bool {
    s.strip_prefix('#').is_some_and(|h| matches!(h.len(), 3 | 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn hex_schema() -> Schema {
    s(true, vec![StrCheck::Test(is_hex, "a hex colour: #rgb, #rrggbb or #rrggbbaa")])
}

fn token_refine(t: &Map<String, Value>, cx: &mut Cx) {
    let at = |f: &str| [Seg::Key(f.to_owned())];
    let kind = str_of(t, "type").unwrap_or("");
    let layer = str_of(t, "layer");
    let has = |f: &str| t.contains_key(f);
    if let Some(alias) = str_of(t, "alias") {
        if layer != Some("slot") {
            cx.add_at(&at("alias"), "only a slot token has an alias (set layer to slot)");
        }
        if Some(alias) == str_of(t, "key") {
            cx.add_at(&at("alias"), "a token cannot alias itself");
        }
        if has("value") {
            cx.add_at(&at("value"), "an alias token takes its value from the target, not value");
        }
        if has("themes") {
            cx.add_at(&at("themes"), "an alias token takes its themes from the target");
        }
        return;
    }
    if layer == Some("slot") {
        cx.add_at(&at("alias"), "a slot token needs an alias");
    }
    if kind == "color" {
        if !has("themes") {
            cx.add_at(&at("themes"), "a colour token needs themes {light, dark}");
        }
        if has("value") {
            cx.add_at(&at("value"), "a colour token has themes, not value");
        }
    } else {
        if !has("value") {
            cx.add_at(&at("value"), format!("a {kind} token needs a value"));
        }
        if has("themes") {
            cx.add_at(&at("themes"), "only colour tokens have themes");
        }
        if has("role") {
            cx.add_at(&at("role"), "only colour tokens have a role");
        }
    }
}

fn token_schema() -> Schema {
    refined(
        vec![
            req("key", token_ref()),
            req("type", enum_(&TOKEN_TYPES)),
            opt("role", enum_(&COLOR_ROLES)),
            opt("layer", enum_(&TOKEN_LAYERS)),
            opt("alias", token_ref()),
            opt("value", str_(200)),
            opt("themes", strict(vec![req("light", hex_schema()), req("dark", hex_schema())])),
            opt("note", text(limits::TEXT)),
        ],
        token_refine,
    )
}

fn type_step_schema() -> Schema {
    use NumCheck::{Int, Max, Min};
    strict(vec![
        req("id", slug()),
        req("size", num(vec![Min(8.0), Max(160.0)])),
        req("lineHeight", num(vec![Min(0.8), Max(3.0)])),
        req("weight", num(vec![Int, Min(100.0), Max(900.0)])),
        opt("family", enum_(&["sans", "serif", "mono", "display"])),
        opt("use", text(120)),
    ])
}

/// The numbers of an OKLch colour string.
#[derive(Clone, Copy, Debug)]
pub struct Oklch {
    pub l: f64,
    pub c: f64,
    pub h: f64,
    pub alpha: f64,
}

pub fn parse_oklch(raw: &str) -> Option<Oklch> {
    let m = gora_scan::jsre!(r"^oklch\(\s*(\d*\.?\d+%?)\s+(\d*\.?\d+)\s+(\d*\.?\d+)(?:deg)?\s*(?:\/\s*(\d*\.?\d+%?)\s*)?\)$", "i").captures(js::trim(raw))?;
    let number = |s: &str| s.parse::<f64>().unwrap_or(f64::NAN);
    let unit = |s: &str| match s.strip_suffix('%') {
        Some(p) => number(p) / 100.0,
        None => number(s),
    };
    let (l, c, h) = (unit(&m[1]), number(&m[2]), number(&m[3]));
    let alpha = m.get(4).map_or(1.0, |a| unit(a.as_str()));
    let fits = [l, c, h, alpha].iter().all(|v| v.is_finite()) && (0.0..=1.0).contains(&l) && (0.0..=0.5).contains(&c) && (0.0..=360.0).contains(&h) && (0.0..=1.0).contains(&alpha);
    fits.then_some(Oklch { l, c, h, alpha })
}

fn oklch_schema() -> Schema {
    s(true, vec![StrCheck::Test(|s| parse_oklch(s).is_some(), "an OKLch colour such as oklch(0.62 0.19 264): lightness 0-1, chroma 0-0.5, hue 0-360")])
}
fn palette_schema() -> Schema {
    strict(PALETTE_KEYS.iter().map(|k| req(k, oklch_schema())).collect())
}
fn fonts_schema() -> Schema {
    strict(vec![req("display", str_(80)), req("body", str_(80)), opt("mono", str_(80))])
}
fn rationale_schema() -> Schema {
    strict(vec![opt("why", text(limits::LONG)), opt("projectDetail", text(limits::LONG)), opt("sources", list(str_(300), 20)), opt("basedOn", enum_(&BASED_ON))])
}

/// The fields a brand and a history entry share, up to `rationale`.
fn brand_fields() -> Vec<Field> {
    vec![
        req("essence", text(limits::LONG)),
        req("tone", text(limits::LONG)),
        req("prohibitions", list(str_(200), limits::PROHIBITIONS)),
        req("tokens", list(token_schema(), limits::TOKENS)),
        req("typeScale", list(type_step_schema(), limits::TYPE_SCALE)),
        opt("spacing", strict(vec![
            req("unit", num(vec![NumCheck::Min(1.0), NumCheck::Max(32.0)])),
            req("scale", Schema::Array { item: Box::new(num(vec![NumCheck::Min(0.0), NumCheck::Max(512.0)])), min: Some(1), max: Some(24) }),
        ])),
        req("radii", list(strict(vec![req("id", slug()), req("px", num(vec![NumCheck::Min(0.0), NumCheck::Max(999.0)]))]), limits::RADII)),
        req("rules", list(strict(vec![req("id", slug()), req("text", str_(limits::TEXT)), opt("check", enum_(&RULE_CHECKS))]), limits::RULES)),
        opt("summary", str_(200)),
        opt("palette", palette_schema()),
        opt("paletteDark", palette_schema()),
        opt("fonts", fonts_schema()),
        opt("mood", str_(120)),
        opt("references", list(str_(200), 6)),
        opt("directionRules", Schema::Array { item: Box::new(str_(200)), min: Some(3), max: Some(5) }),
    ]
}
fn overrides_field() -> Field {
    opt("overrides", list(strict(vec![req("app", slug()), req("tokens", list(token_schema(), 100))]), limits::OVERRIDES))
}

/// Alias chains inside one set of tokens: no cycle, and an alias points at a token of the same type.
fn alias_issues(all: &[&Value], own: &[Value], path: &[Seg], cx: &mut Cx) {
    let field = |t: &Value, k: &str| t.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let by_key: HashMap<String, &Value> = all.iter().map(|t| (field(t, "key"), *t)).collect();
    for (i, t) in own.iter().enumerate() {
        let alias = field(t, "alias");
        if alias.is_empty() {
            continue;
        }
        let mut at = path.to_vec();
        at.extend([Seg::Index(i), Seg::Key("alias".into())]);
        let (key, kind) = (field(t, "key"), field(t, "type"));
        let target = by_key.get(&alias).copied();
        if let Some(target) = target
            && field(target, "type") != kind
        {
            cx.add_at(&at, format!("{key} ({kind}) aliases {alias}, a {} token", field(target, "type")));
        }
        let mut seen = HashSet::from([key.clone()]);
        let mut cur = target;
        while let Some(c) = cur {
            let next = field(c, "alias");
            if next.is_empty() {
                break;
            }
            if seen.contains(&next) {
                cx.add_at(&at, format!("alias cycle through {key}"));
                break;
            }
            seen.insert(field(c, "key"));
            cur = by_key.get(&next).copied();
        }
    }
}

fn brand_checks(b: &Map<String, Value>, cx: &mut Cx) {
    let tokens = list_of(b, "tokens");
    let mut seen = HashSet::new();
    let key_of = |t: &Value| t.get("key").and_then(Value::as_str).unwrap_or("").to_owned();
    for (i, t) in tokens.iter().enumerate() {
        let key = key_of(t);
        if !seen.insert(key.clone()) {
            cx.add_at(&[Seg::Key("tokens".into()), Seg::Index(i), Seg::Key("key".into())], format!("duplicate token {key}"));
        }
    }
    let base: Vec<&Value> = tokens.iter().collect();
    alias_issues(&base, tokens, &[Seg::Key("tokens".into())], cx);
    let mut total = tokens.len();
    for (oi, o) in list_of(b, "overrides").iter().enumerate() {
        let own = o.get("tokens").and_then(Value::as_array).map_or(&[] as &[Value], Vec::as_slice);
        total += own.len();
        let replaced: HashSet<String> = own.iter().map(key_of).collect();
        let mut all: Vec<&Value> = base.iter().copied().filter(|t| !replaced.contains(&key_of(t))).collect();
        all.extend(own.iter());
        alias_issues(&all, own, &[Seg::Key("overrides".into()), Seg::Index(oi), Seg::Key("tokens".into())], cx);
    }
    unique_ids(b, "typeScale", "type step", cx);
    unique_ids(b, "radii", "radius", cx);
    unique_ids(b, "rules", "rule", cx);
    if total > limits::TOKENS {
        cx.add_at(&[Seg::Key("tokens".into())], format!("at most {} tokens in total", limits::TOKENS));
    }
}

pub static BRAND: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = vec![req("key", Schema::LiteralStr("brand"))];
    fields.extend(brand_fields());
    fields.push(opt("rationale", rationale_schema()));
    fields.push(overrides_field());
    refined(fields, brand_checks)
});

pub static BRAND_OPTION: LazyLock<Schema> = LazyLock::new(|| {
    let mut fields = vec![
        req("key", s(false, vec![StrCheck::Test(|s| s.strip_prefix("brand-option:").is_some_and(is_word), "Invalid")])),
        opt("title", str_(80)),
        opt("archivedAt", num(vec![NumCheck::Int, NumCheck::Positive])),
    ];
    fields.extend(brand_fields());
    // the shape keeps `rationale` where the shared fields have it: before `overrides`
    fields.push(opt("rationale", Schema::Union(vec![rationale_schema(), text(limits::TEXT)])));
    fields.push(overrides_field());
    refined(fields, brand_checks)
});

// ---- components, screens, journeys, manifest ----
pub static COMPONENT: LazyLock<Schema> = LazyLock::new(|| {
    refined(
        vec![
            req("key", component_ref()),
            opt("name", text(80)),
            req("purpose", text(limits::TEXT)),
            opt("uses", list(uses_ref(), limits::USES)),
            opt("variants", list(slug(), limits::VARIANTS)),
            req("states", list(state_schema(), limits::STATES)),
            opt("source", source_schema()),
        ],
        |c, cx| {
            unique_ids(c, "states", "state", cx);
            let key = c.get("key");
            if key.is_some_and(|k| list_of(c, "uses").contains(k)) {
                cx.add_at(&[Seg::Key("uses".into())], "a component cannot use itself");
            }
        },
    )
});

fn action_refine(a: &Map<String, Value>, cx: &mut Cx) {
    let kind = str_of(a, "kind").unwrap_or("").to_owned();
    let need = |field: &str, cx: &mut Cx| {
        if str_of(a, field).is_none_or(str::is_empty) {
            cx.add_at(&[Seg::Key(field.to_owned())], format!("a {kind} action needs {field}"));
        }
    };
    let forbid = |fields: &[&str], cx: &mut Cx| {
        for field in fields {
            if a.contains_key(*field) {
                cx.add_at(&[Seg::Key((*field).to_owned())], format!("a {kind} action has no {field}"));
            }
        }
    };
    match kind.as_str() {
        "navigate" => {
            need("to", cx);
            forbid(&["calls", "localReason", "onSuccess", "onError", "planned"], cx);
        }
        "mutate" => {
            need("calls", cx);
            forbid(&["to", "localReason", "mode"], cx);
        }
        "local" => {
            need("localReason", cx);
            forbid(&["to", "calls", "onSuccess", "onError", "planned", "mode"], cx);
        }
        _ => {}
    }
}

pub static SCREEN: LazyLock<Schema> = LazyLock::new(|| {
    let region = strict(vec![req("id", slug()), opt("label", text(80)), req("uses", list(component_ref(), limits::USES)), opt("note", text(limits::TEXT))]);
    let data = strict(vec![req("id", slug()), req("reads", endpoint_ref()), opt("planned", Schema::Bool), opt("by", Schema::LiteralStr("canvas"))]);
    let action = refined(
        vec![
            req("id", slug()),
            req("kind", enum_(&ACTION_KINDS)),
            opt("label", text(80)),
            opt("region", slug()),
            opt("to", screen_ref()),
            opt("calls", endpoint_ref()),
            opt("planned", Schema::Bool),
            opt("mode", enum_(&["push", "replace", "overlay"])),
            opt("el", text(120)),
            opt("trigger", text(40)),
            opt("localReason", text(limits::TEXT)),
            opt("onSuccess", text(limits::TEXT)),
            opt("onError", text(limits::TEXT)),
        ],
        action_refine,
    );
    refined(
        vec![
            req("key", screen_ref()),
            opt("name", text(80)),
            req("route", s(true, vec![StrCheck::Min(1), StrCheck::Max(200), StrCheck::Test(|r| r.starts_with('/'), "a route starts with /")])),
            req("purpose", text(limits::TEXT)),
            req("regions", list(region, limits::REGIONS)),
            req("states", list(state_schema(), limits::STATES)),
            req("data", list(data, limits::DATA)),
            req("actions", list(action, limits::ACTIONS)),
            opt("source", source_schema()),
        ],
        |sc, cx| {
            unique_ids(sc, "regions", "region", cx);
            unique_ids(sc, "states", "state", cx);
            unique_ids(sc, "data", "data", cx);
            unique_ids(sc, "actions", "action", cx);
            let regions: HashSet<&str> = list_of(sc, "regions").iter().filter_map(|r| r.get("id").and_then(Value::as_str)).collect();
            for (i, a) in list_of(sc, "actions").iter().enumerate() {
                if let Some(region) = a.get("region").and_then(Value::as_str)
                    && !regions.contains(region)
                {
                    let id = a.get("id").and_then(Value::as_str).unwrap_or("");
                    cx.add_at(
                        &[Seg::Key("actions".into()), Seg::Index(i), Seg::Key("region".into())],
                        format!("action \"{id}\" names region \"{region}\", which the screen does not have"),
                    );
                }
            }
        },
    )
});

pub static JOURNEY: LazyLock<Schema> = LazyLock::new(|| {
    let step = strict(vec![req("ref", step_ref()), opt("note", text(limits::TEXT))]);
    strict(vec![
        req("key", journey_ref()),
        opt("name", text(80)),
        req("purpose", text(limits::TEXT)),
        req("steps", Schema::Array { item: Box::new(step), min: Some(1), max: Some(limits::STEPS) }),
        req("successEnd", step_ref()),
        opt("implements", list(process_ref(), 10)),
    ])
});

pub static MANIFEST: LazyLock<Schema> = LazyLock::new(|| {
    let app = strict(vec![req("id", slug()), req("kind", enum_(&APP_KINDS)), opt("dir", text(200)), opt("framework", text(60))]);
    refined(
        vec![
            req("version", Schema::LiteralNum(1)),
            req("apps", list(app, limits::APPS)),
            opt("project", enum_(&["new", "existing"])),
            opt("checks", Schema::Record { keys: Some(Box::new(Schema::Enum(CHECK_IDS.as_slice()))), values: Box::new(enum_(&SEVERITIES)), max_keys: None }),
        ],
        |m, cx| unique_ids(m, "apps", "app", cx),
    )
});

// ---- approvals and claims (profile storage) ----
fn is_sha256(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub static APPROVALS: LazyLock<Schema> = LazyLock::new(|| {
    let approval = || {
        strict(vec![
            req("stage", enum_(&["brand", "ux"])),
            req("hash", s(false, vec![StrCheck::Test(is_sha256, "Invalid")])),
            req("at", num(vec![NumCheck::Int, NumCheck::Positive])),
            opt("files", Schema::Record { keys: Some(Box::new(s(false, vec![StrCheck::Max(300)]))), values: Box::new(s(false, vec![StrCheck::Test(is_sha256, "Invalid")])), max_keys: Some((600, "at most 600 files")) }),
        ])
    };
    strict(vec![opt("brand", approval()), opt("ux", approval())])
});

pub static CLAIM: LazyLock<Schema> = LazyLock::new(|| {
    strict(vec![
        req("key", screen_ref()),
        req("by", str_(120)),
        opt("note", text(200)),
        req("since", num(vec![NumCheck::Int, NumCheck::Min(0.0)])),
        req("expiresAt", num(vec![NumCheck::Int, NumCheck::Min(0.0)])),
    ])
});
