//! One `key=value` applied to the node being written, and the `go=` link.
use super::text::is_plain_number;
use super::values::*;
use super::vocab::{self, get, keys};
use super::{BoardRef, SceneRefs};
use crate::brand_bridge::CanvasScales;
use crate::model::{Field, FieldValue};
use crate::scales::{BUILTIN_FONT, RADIUS, SHADOWS, SPACE, TEXT_STYLES, lookup};
use crate::schema::{Cx, Issue};
use crate::tokens::suggest_token;
use crate::{js, json};
use serde_json::{Map, Value, json};

/// The node before its fields are validated: what the keys said, by field name, in the order they said it.
pub(crate) type Draft = Map<String, Value>;

/// What a line says beside the node's fields.
#[derive(Default)]
pub(crate) struct Loc<'a> {
    pub scales: Option<&'a CanvasScales>,
    pub fonts: Option<&'a [String]>,
    pub explicit_w: bool,
    pub explicit_h: bool,
    /// x or y was written (not raw).
    pub xy: bool,
    pub go_target: Option<String>,
    pub trigger: Option<&'static str>,
    pub anim: Option<String>,
    pub ms: Option<f64>,
    pub ease: Option<String>,
    pub warnings: Vec<(String, Option<String>)>,
}

impl Loc<'_> {
    pub fn warn(&mut self, message: impl Into<String>, hint: Option<String>) {
        self.warnings.push((message.into(), hint));
    }
}

fn set_in(d: &mut Draft, group: &str, key: &str, value: Value) {
    let slot = d.entry(group).or_insert_with(|| Value::Object(Map::new()));
    if !slot.is_object() {
        *slot = Value::Object(Map::new());
    }
    if let Some(map) = slot.as_object_mut() {
        map.insert(key.to_string(), value);
    }
}

pub(crate) fn set_style(d: &mut Draft, key: &str, value: impl Into<Value>) {
    set_in(d, "style", key, value.into());
}

fn set_gora(d: &mut Draft, key: &str, value: impl Into<Value>) {
    set_in(d, "gora", key, value.into());
}

fn push_effects(d: &mut Draft, effects: impl IntoIterator<Item = Value>) {
    // in place: a line may carry thousands of shadows
    match d.get_mut("effects") {
        Some(Value::Array(list)) => list.extend(effects),
        _ => drop(d.insert("effects".into(), effects.into_iter().collect())),
    }
}

/// The known word a typo most likely means.
pub(crate) fn nearest<'a>(word: &str, keys: impl IntoIterator<Item = &'a str>) -> Option<String> {
    suggest_token(word, keys)
}

fn pick<T: Copy>(table: &[(&str, T)], v: &str, what: &str, hint: &str) -> Result<T, Bad> {
    get(table, &js::trim(v).to_lowercase()).ok_or_else(|| Bad::hint(format!("{what}={v}: not known"), hint))
}

/// `{...built in, ...project}` in `Object.keys` order.
fn words(built_in: &[(&str, f64)], project: Option<&indexmap::IndexMap<String, f64>>) -> Words {
    let mut out: indexmap::IndexMap<String, f64> = built_in.iter().map(|(k, v)| (k.to_string(), *v)).collect();
    for (k, v) in project.into_iter().flatten() {
        out.insert(k.clone(), *v);
    }
    let mut list: Words = out.into_iter().collect();
    list.sort_by_key(|(k, _)| if json::is_index(k) { k.parse::<u64>().unwrap_or(u64::MAX) } else { u64::MAX });
    list
}

/// What `FIELD_SCHEMAS[field].safeParse` gives: the parsed value, or the issues.
pub(crate) fn schema_parse(field: Field, value: &Value) -> Result<Value, Vec<Issue>> {
    field_value(field, value).map(|v| v.to_value())
}

/// The typed value of a draft field.
pub(crate) fn field_value(field: Field, value: &Value) -> Result<FieldValue, Vec<Issue>> {
    if value.as_str() == Some(NAN_MARK) {
        return Err(vec![Issue { path: String::new(), message: "Expected number, received nan".into() }]);
    }
    let mut cx = Cx::default();
    match FieldValue::parse(field, value, &mut cx) {
        Some(v) if cx.count == 0 => Ok(v),
        _ => Err(cx.issues),
    }
}

fn first_message(issues: &[Issue]) -> &str {
    issues.first().map_or("invalid", |i| i.message.as_str())
}

pub(crate) fn text_style(word: &str) -> bool {
    lookup(&TEXT_STYLES, &js::trim(word).to_lowercase()).is_some()
}

fn style_names() -> String {
    TEXT_STYLES.iter().map(|s| s.0).collect::<Vec<_>>().join("|")
}

fn weight(val: &str) -> Option<f64> {
    get(&vocab::WEIGHTS, val)
}

/// `^(?:"([^"]+)"|([^/]*))(?:\/([^/]*))?(?:\/([^/]*))?(?:\/([^/]*))?$`
fn font_parts(v: &str) -> Option<(&str, [Option<&str>; 3])> {
    // up to three `/part` after the family
    let tail = |rest: &str| rest.is_empty() || (rest.starts_with('/') && rest.matches('/').count() <= 3);
    let (family, rest) = match v.strip_prefix('"').and_then(|q| q.split_once('"')) {
        Some((name, rest)) if !name.is_empty() && tail(rest) => (name, rest),
        _ => {
            let end = v.find('/').unwrap_or(v.len());
            (&v[..end], &v[end..])
        }
    };
    if !tail(rest) {
        return None;
    }
    let mut parts = rest.split('/').skip(1);
    Some((family, [parts.next(), parts.next(), parts.next()]))
}

pub(crate) fn apply_key(d: &mut Draft, key: &str, val: &str, loc: &mut Loc<'_>) -> Result<(), Bad> {
    let k = key.to_lowercase();
    match k.as_str() {
        "x" => {
            d.insert("x".into(), jnum(num(val)?));
            loc.xy = true;
        }
        "y" => {
            d.insert("y".into(), jnum(num(val)?));
            loc.xy = true;
        }
        "w" | "width" | "h" | "height" => {
            let horizontal = k.starts_with('w');
            let sizing = if horizontal { "layoutSizingHorizontal" } else { "layoutSizingVertical" };
            let word = js::trim(val).to_lowercase();
            if matches!(word.as_str(), "fill" | "hug" | "fixed") {
                d.insert(sizing.into(), word.to_uppercase().into());
                if word != "fixed" {
                    return Ok(());
                }
            } else {
                d.insert(if horizontal { "w" } else { "h" }.into(), jnum(num(val)?));
                d.shift_remove(sizing);
            }
            if horizontal {
                loc.explicit_w = true;
            } else {
                loc.explicit_h = true;
            }
        }
        "minw" => {
            d.insert("minWidth".into(), jnum(num(val)?));
        }
        "maxw" => {
            d.insert("maxWidth".into(), jnum(num(val)?));
        }
        "minh" => {
            d.insert("minHeight".into(), jnum(num(val)?));
        }
        "maxh" => {
            d.insert("maxHeight".into(), jnum(num(val)?));
        }
        "gap" => {
            let w = words(&SPACE, loc.scales.map(|s| &s.space));
            let n = nums(val, 1, 2, "gap", Some(&w))?;
            d.insert("itemSpacing".into(), jnum(n[0]));
            if let Some(b) = n.get(1) {
                d.insert("counterAxisSpacing".into(), jnum(*b));
            }
        }
        "pad" | "padding" => {
            let w = words(&SPACE, loc.scales.map(|s| &s.space));
            let p = nums(val, 1, 4, "pad", Some(&w))?;
            let [t, r, b, l] = match *p.as_slice() {
                [a] => [a, a, a, a],
                [a, b] => [a, b, a, b],
                [a, b, c] => [a, b, c, b],
                [a, b, c, d] => [a, b, c, d],
                _ => return Ok(()),
            };
            d.insert("paddingTop".into(), jnum(t));
            d.insert("paddingRight".into(), jnum(r));
            d.insert("paddingBottom".into(), jnum(b));
            d.insert("paddingLeft".into(), jnum(l));
        }
        "jc" => {
            let v = pick(&vocab::ALIGN_MAIN, val, "jc", "start, center, end, between")?;
            d.insert("primaryAxisAlignItems".into(), v.into());
        }
        "ai" => {
            let v = pick(&vocab::ALIGN_CROSS, val, "ai", "start, center, end, baseline")?;
            d.insert("counterAxisAlignItems".into(), v.into());
        }
        "grid" => {
            let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
            let Some((c, r)) = js::trim(val).split_once('x').filter(|(c, r)| digits(c) && digits(r)) else {
                return Err(Bad::new(format!("grid={val}: use columnsXrows, like grid=3x2")));
            };
            let (c, r) = (number_of(c), number_of(r));
            d.insert("layoutMode".into(), "GRID".into());
            d.insert("gridColumnCount".into(), jnum(c));
            d.insert("gridRowCount".into(), jnum(r));
        }
        "fill" | "bg" | "background" => {
            let v = paints_of(val)?;
            d.insert("fills".into(), Value::Array(v));
        }
        "src" => {
            let paint = if val.starts_with("img:") { paint_of(val)? } else { paint_of(&format!("img:{val}"))? };
            d.insert("fills".into(), json!([paint]));
        }
        "stroke" => {
            let parts = split_top(val, '/');
            let color = js::trim(&parts[0]);
            let strokes = if color == "none" { Vec::new() } else { split_top(color, ',').iter().map(|p| paint_of(p)).collect::<Result<_, _>>()? };
            d.insert("strokes".into(), Value::Array(strokes));
            if let Some(w) = parts.get(1).filter(|p| !p.is_empty()) {
                d.insert("strokeWeight".into(), jnum(num(w)?));
            }
            if let Some(a) = parts.get(2) {
                let table = [("in", "INSIDE"), ("inside", "INSIDE"), ("out", "OUTSIDE"), ("outside", "OUTSIDE"), ("center", "CENTER")];
                d.insert("strokeAlign".into(), pick(&table, a, "stroke align", "in, out, center")?.into());
            }
        }
        "dash" => {
            let n = nums(val, 1, 6, "dash", None)?;
            d.insert("strokeDashes".into(), n.into_iter().map(jnum).collect());
        }
        "sides" => {
            let s = nums(val, 4, 4, "sides", None)?;
            d.insert("individualStrokeWeights".into(), json!({ "top": jnum(s[0]), "right": jnum(s[1]), "bottom": jnum(s[2]), "left": jnum(s[3]) }));
        }
        "r" | "radius" | "round" => {
            let w = words(&RADIUS, loc.scales.map(|s| &s.radius));
            let p = nums(val, 1, 4, "r", Some(&w))?;
            match p.len() {
                1 => {
                    d.insert("cornerRadius".into(), jnum(p[0]));
                }
                4 => {
                    d.insert("rectangleCornerRadii".into(), p.into_iter().map(jnum).collect());
                }
                _ => return Err(Bad::new("r takes 1 or 4 numbers: r=12 or r=12,12,0,0 (top-left, top-right, bottom-right, bottom-left)")),
            }
        }
        "smooth" => {
            d.insert("cornerSmoothing".into(), jnum(num(val)?));
        }
        "op" | "opacity" => {
            let n = num(&val.replacen('%', "", 1))?;
            d.insert("opacity".into(), jnum(if val.contains('%') { n / 100.0 } else { n }));
        }
        "blend" => {
            let hint = keys(&vocab::BLEND_WORDS).take(6).collect::<Vec<_>>().join(", ");
            d.insert("blendMode".into(), pick(&vocab::BLEND_WORDS, val, "blend", &hint)?.into());
        }
        "rot" | "rotate" | "rotation" => {
            d.insert("rotation".into(), jnum(num(&val.replacen("deg", "", 1))?));
        }
        "shadow" | "ishadow" => return shadow(d, &k, val),
        "blur" | "bblur" => {
            let kind = if k == "blur" { "LAYER_BLUR" } else { "BACKGROUND_BLUR" };
            let radius = num(val)?;
            push_effects(d, [json!({ "type": kind, "visible": true, "radius": jnum(radius) })]);
        }
        "mask" => {
            d.insert("isMask".into(), true.into());
            let table = [("alpha", "ALPHA"), ("lum", "LUMINANCE"), ("luminance", "LUMINANCE"), ("vec", "VECTOR"), ("vector", "VECTOR"), ("", "ALPHA"), ("true", "ALPHA")];
            d.insert("maskType".into(), pick(&table, val, "mask", "alpha, lum, vec")?.into());
        }
        "font" => return font(d, val, loc),
        "ts" | "t" => {
            let Some(st) = lookup(&TEXT_STYLES, &js::trim(val).to_lowercase()) else {
                return Err(Bad::hint(format!("t={val}: not a text style"), format!("t={}", style_names())));
            };
            set_style(d, "fontFamily", BUILTIN_FONT);
            set_style(d, "fontWeight", st.weight);
            set_style(d, "fontSize", st.size);
            set_style(d, "lineHeightPx", st.line_height);
            set_style(d, "lineHeightUnit", "PIXELS");
            if let Some(ls) = st.letter_spacing {
                set_style(d, "letterSpacing", ls);
            }
            if let Some(color) = st.color {
                d.insert("fills".into(), json!([{ "type": "SOLID", "color": color }]));
            }
        }
        "size" | "fs" | "fontsize" => set_style(d, "fontSize", jnum(num(val)?)),
        "weight" | "fw" => {
            let w = match weight(&val.to_lowercase()) {
                Some(w) => w,
                None => num(val)?,
            };
            set_style(d, "fontWeight", jnum(w));
        }
        "c" | "color" | "tc" => {
            let paint = paint_of(val)?;
            d.insert("fills".into(), json!([paint]));
        }
        "ta" => {
            let table = [("left", "LEFT"), ("center", "CENTER"), ("right", "RIGHT"), ("just", "JUSTIFIED"), ("justify", "JUSTIFIED"), ("start", "LEFT"), ("end", "RIGHT")];
            set_style(d, "textAlignHorizontal", pick(&table, val, "ta", "left, center, right, just")?);
        }
        "va" => {
            let table = [("top", "TOP"), ("mid", "CENTER"), ("middle", "CENTER"), ("center", "CENTER"), ("bottom", "BOTTOM")];
            set_style(d, "textAlignVertical", pick(&table, val, "va", "top, mid, bottom")?);
        }
        "ls" => set_style(d, "letterSpacing", jnum(num(val)?)),
        "lh" => {
            set_style(d, "lineHeightPx", jnum(num(val)?));
            set_style(d, "lineHeightUnit", "PIXELS");
        }
        "case" => {
            let table = [("upper", "UPPER"), ("lower", "LOWER"), ("title", "TITLE"), ("none", "ORIGINAL"), ("original", "ORIGINAL"), ("smallcaps", "SMALL_CAPS")];
            set_style(d, "textCase", pick(&table, val, "case", "upper, lower, title")?);
        }
        "auto" => {
            let table = [("w", "WIDTH_AND_HEIGHT"), ("wh", "WIDTH_AND_HEIGHT"), ("h", "HEIGHT"), ("none", "NONE"), ("fixed", "NONE"), ("truncate", "TRUNCATE")];
            set_style(d, "textAutoResize", pick(&table, val, "auto", "w, h, wh, none")?);
        }
        "lines" => {
            set_style(d, "textTruncation", "ENDING");
            set_style(d, "maxLines", jnum(num(val)?));
        }
        "go" => {
            let gv = js::trim(val);
            if let Some(url) = strip_ci(gv, "url:")
                && !allowed_link(url)
            {
                return Err(Bad::hint(format!("go={val}: only http, https, mailto, tel and /path links are allowed"), "go=url:https://example.com"));
            }
            loc.go_target = Some(val.to_string());
        }
        "on" => loc.trigger = Some(pick(&vocab::TRIGGERS, val, "on", "click, press, hover, drag")?),
        "anim" => {
            let word = js::trim(val).to_lowercase();
            if !vocab::ANIMS.iter().any(|a| a.0 == word) {
                let all = vocab::ANIMS.iter().map(|a| a.0).collect::<Vec<_>>().join(", ");
                return Err(Bad::hint(format!("anim={val}: not known"), all));
            }
            loc.anim = Some(word);
        }
        "ms" => loc.ms = Some(num(val)?),
        "ease" => {
            pick(&vocab::EASES, val, "ease", "in, out, inout, linear")?;
            loc.ease = Some(js::trim(val).to_lowercase());
        }
        "bind" => set_gora(d, "bind", val),
        "data" => set_data(d, "source", val),
        "repeat" => set_data(d, "repeat", val),
        "role" => set_gora(d, "role", val),
        "note" => set_gora(d, "note", val),
        "icon" => {
            let names = || crate::render::CANVAS_ICONS.iter().map(|i| i.0);
            if !names().any(|n| n == val) {
                let hint = match nearest(val, names()) {
                    Some(near) => format!("did you mean {near}?"),
                    None => format!("icons: {}", names().collect::<Vec<_>>().join(" ")),
                };
                loc.warn(format!("unknown icon {val}"), Some(hint));
            }
            set_gora(d, "icon", val);
        }
        "screen" | "dev" => {} // board keys, read by the caller
        "constraints" => {
            let mut parts = val.split(',').map(|s| js::trim(s).to_lowercase());
            let side = |part: Option<String>, table: &[(&str, &'static str)]| match part {
                Some(p) if !p.is_empty() => get(table, &p),
                _ => Some("MIN"),
            };
            let h = side(parts.next(), &vocab::CONSTRAINT_H);
            let v = side(parts.next(), &vocab::CONSTRAINT_V);
            let (Some(h), Some(v)) = (h, v) else {
                return Err(Bad::hint(format!("constraints={val}: horizontal l|r|c|lr|scale, vertical t|b|c|tb|scale"), "constraints=lr,top"));
            };
            d.insert("constraints".into(), json!({ "horizontal": h, "vertical": v }));
        }
        "pts" => {
            d.insert("pointCount".into(), jnum(num(val)?));
        }
        "d" => {
            d.insert("fillGeometry".into(), json!([{ "path": val, "windingRule": "NONZERO" }]));
        }
        "bool" => {
            let table = [("union", "UNION"), ("sub", "SUBTRACT"), ("subtract", "SUBTRACT"), ("int", "INTERSECT"), ("intersect", "INTERSECT"), ("xor", "EXCLUDE"), ("exclude", "EXCLUDE")];
            d.insert("booleanOperation".into(), pick(&table, val, "bool", "union, sub, int, xor")?.into());
        }
        "raw" => return raw(d, val),
        _ => return full_field(d, key, &k, val, loc),
    }
    Ok(())
}

fn set_data(d: &mut Draft, key: &str, val: &str) {
    let mut data = match d.get("gora").and_then(|g| g.get("data")) {
        Some(Value::Object(m)) => m.clone(),
        _ => Map::new(),
    };
    data.insert(key.to_string(), val.into());
    set_gora(d, "data", Value::Object(data));
}

pub(crate) fn strip_ci<'a>(s: &'a str, prefix: &str) -> Option<&'a str> {
    s.get(..prefix.len()).is_some_and(|p| p.eq_ignore_ascii_case(prefix)).then(|| &s[prefix.len()..])
}

/// `^url:(https?:\/\/|mailto:|tel:|\/(?!\/))`, after `url:`.
fn allowed_link(url: &str) -> bool {
    ["http://", "https://", "mailto:", "tel:"].iter().any(|p| strip_ci(url, p).is_some()) || (url.starts_with('/') && !url.starts_with("//"))
}

fn shadow(d: &mut Draft, k: &str, val: &str) -> Result<(), Bad> {
    let word = js::trim(val).to_lowercase();
    if k == "shadow"
        && let Some(specs) = lookup(&SHADOWS, &word)
    {
        push_effects(d, specs.iter().map(|e| {
            json!({ "type": "DROP_SHADOW", "visible": true, "color": e.color, "offset": { "x": 0, "y": e.y }, "radius": e.blur, "spread": e.spread.unwrap_or(0.0), "blendMode": "NORMAL" })
        }));
        return Ok(());
    }
    if word == "none" {
        d.insert("effects".into(), json!([]));
        return Ok(());
    }
    if !word.is_empty() && word.bytes().all(|b| b.is_ascii_lowercase()) {
        let names = SHADOWS.iter().map(|s| s.0).collect::<Vec<_>>().join("|");
        return Err(Bad::hint(format!("shadow={val}: not known"), format!("shadow={names} or x,y,blur[,spread],colour")));
    }
    let all = split_top(val, ',');
    let parts: Vec<&str> = all.iter().map(|s| js::trim(s)).collect();
    if parts.len() < 4 || parts.len() > 5 {
        return Err(Bad::hint(format!("{k}={val}: use x,y,blur[,spread],colour"), "shadow=0,4,12,#0003"));
    }
    let color = color_of(parts[parts.len() - 1])?;
    let n = parts[..parts.len() - 1].iter().map(|p| num(p)).collect::<Result<Vec<_>, _>>()?;
    let kind = if k == "shadow" { "DROP_SHADOW" } else { "INNER_SHADOW" };
    push_effects(d, [json!({ "type": kind, "visible": true, "color": color, "offset": { "x": jnum(n[0]), "y": jnum(n[1]) }, "radius": jnum(n[2]), "spread": n.get(3).map_or_else(|| json!(0), |v| jnum(*v)), "blendMode": "NORMAL" })]);
    Ok(())
}

fn font(d: &mut Draft, val: &str, loc: &mut Loc<'_>) -> Result<(), Bad> {
    let Some((family, [wv, size, line])) = font_parts(js::trim(val)) else {
        return Err(Bad::hint(format!("font={val}: use family/weight/size[/line-height]"), "font=Geist/600/20, or a style word: t=title|h|body|label|sub|cap"));
    };
    let family = js::trim(family);
    if !family.is_empty() {
        set_style(d, "fontFamily", family);
        if let Some(fonts) = loc.fonts
            && family != BUILTIN_FONT
            && family != "PT Sans"
            && !fonts.iter().any(|f| f == family)
        {
            loc.warn(format!("font {family} is not on the page: the text is drawn in {BUILTIN_FONT}"), Some("leave the family out (Geist) or download the font first".into()));
        }
    }
    if let Some(w) = wv.map(|w| js::trim(w).to_lowercase()).filter(|w| !w.is_empty()) {
        let w = match weight(&w) {
            Some(w) => w,
            None => num_as(&w, "a weight like 400 or bold")?,
        };
        set_style(d, "fontWeight", jnum(w));
    }
    if let Some(size) = size.filter(|s| !js::trim(s).is_empty()) {
        set_style(d, "fontSize", jnum(num(size)?));
    }
    if let Some(line) = line.filter(|s| !js::trim(s).is_empty()) {
        set_style(d, "lineHeightPx", jnum(num(line)?));
        set_style(d, "lineHeightUnit", "PIXELS");
    }
    Ok(())
}

fn raw(d: &mut Draft, val: &str) -> Result<(), Bad> {
    let parsed = json::parse_overflow(val).ok_or_else(|| Bad::new("raw= must be a JSON object, like raw={\"strokeCap\":\"ROUND\"}"))?;
    let Value::Object(obj) = parsed else { return Err(Bad::new("raw= must be a JSON object")) };
    for (rk, rv) in gora_jsval::js_entries(&obj) {
        if rk == "ext" {
            d.insert("ext".into(), rv.clone());
            continue;
        }
        let Some(field) = Field::from_name(rk) else {
            return Err(Bad { message: format!("raw: unknown field {rk}"), hint: nearest(rk, Field::ALL.iter().map(|f| f.name())) });
        };
        if rv.is_null() {
            if let Value::Array(removed) = d.entry("__remove").or_insert_with(|| Value::Array(Vec::new())) {
                removed.push(rk.as_str().into());
            }
            continue;
        }
        let value = schema_parse(field, rv).map_err(|e| Bad::new(format!("raw: {rk}: {}", first_message(&e))))?;
        d.insert(rk.clone(), value);
    }
    Ok(())
}

/// A full Figma field name as a key.
fn full_field(d: &mut Draft, key: &str, lower: &str, val: &str, loc: &mut Loc<'_>) -> Result<(), Bad> {
    let Some(&field) = Field::ALL.iter().find(|f| f.name().to_lowercase() == lower).filter(|f| **f != Field::Ext) else {
        let all = vocab::SCENE_KEYS.iter().copied().chain(["size"]).chain(Field::ALL.iter().map(|f| f.name()));
        let hint = nearest(lower, all).map(|near| format!("did you mean {near}?"));
        loc.warn(format!("unknown key {key}"), hint);
        return Ok(());
    };
    let t = js::trim(val);
    let mut value = Value::String(val.to_string());
    if t.starts_with(['[', '{']) || t == "true" || t == "false" {
        value = json::parse_overflow(t).ok_or_else(|| Bad::new(format!("{key}: not valid JSON")))?;
    } else if is_plain_number(t.strip_suffix("px").unwrap_or(t)) {
        value = jnum(number_of(&t.replacen("px", "", 1)));
    }
    let mut parsed = schema_parse(field, &value);
    // an enum written in lower case (`layoutMode=horizontal`, `strokeAlign=center`)
    if parsed.is_err()
        && let Some(s) = value.as_str().filter(|s| *s != NAN_MARK && json::overflow(s).is_none())
    {
        let upper = js::trim(s).to_uppercase().replace('-', "_");
        if let Ok(v) = schema_parse(field, &Value::String(upper)) {
            parsed = Ok(v);
        }
    }
    let parsed = parsed.map_err(|e| Bad::new(format!("{key}={val}: {}", first_message(&e))))?;
    d.insert(field.name().into(), parsed);
    Ok(())
}

/// The `go=` of a line as an interaction.
pub(crate) fn go_actions(loc: &mut Loc<'_>, refs: &dyn SceneRefs, d: &mut Draft) {
    let Some(raw) = loc.go_target.clone() else { return };
    let anim = loc.anim.as_deref().and_then(|w| vocab::ANIMS.iter().find(|a| a.0 == w));
    let transition = (anim.is_some() || loc.ms.is_some() || loc.ease.is_some()).then(|| {
        let mut t = Map::new();
        t.insert("type".into(), anim.map_or("DISSOLVE", |a| a.1).into());
        if let Some(direction) = anim.and_then(|a| a.2) {
            t.insert("direction".into(), direction.into());
        }
        t.insert("duration".into(), jnum(loc.ms.unwrap_or(300.0) / 1000.0));
        let ease = get(&vocab::EASES, loc.ease.as_deref().unwrap_or("out")).unwrap_or("EASE_OUT");
        t.insert("easing".into(), json!({ "type": ease }));
        Value::Object(t)
    });
    let t = js::trim(&raw);
    let action = if t == "back" {
        Some(json!({ "type": "BACK" }))
    } else if strip_ci(t, "url:").is_some() {
        Some(json!({ "type": "URL", "url": &t[4..], "openInNewTab": true }))
    } else {
        let over = strip_ci(t, "overlay:");
        let overlay = over.is_some();
        let reference = over.unwrap_or(t);
        match refs.board_ref(reference) {
            Some(BoardRef { id, screen }) => {
                let mut a = Map::new();
                a.insert("type".into(), "NODE".into());
                a.insert("destinationId".into(), id.into());
                a.insert("navigation".into(), if overlay { "OVERLAY" } else { "NAVIGATE" }.into());
                if let Some(tr) = transition {
                    a.insert("transition".into(), tr);
                }
                if let Some(screen) = screen.filter(|s| !s.is_empty() && !overlay) {
                    set_gora(d, "go", screen);
                }
                Some(Value::Object(a))
            }
            None => {
                if reference.starts_with("screen:") {
                    set_gora(d, "go", reference);
                    loc.warn(format!("go={raw}: that screen is not drawn yet, kept as a pending link"), Some("draw it, then run the link action".into()));
                } else {
                    loc.warn(format!("go={raw}: no board has that screen key, id or name"), Some("go=screen:app/slug, go=board:<id>, go=<board name>, go=back, go=url:https://...".into()));
                }
                None
            }
        }
    };
    if let Some(action) = action {
        let trigger = loc.trigger.unwrap_or("ON_CLICK");
        d.insert("interactions".into(), json!([{ "trigger": { "type": trigger }, "actions": [action] }]));
    }
}

