//! Figma file JSON (the REST shape) to a Gora document. No network, no disk, no token.
//!
//! Pages become pages, top-level frames (also those inside sections) become boards, components stay components, an instance keeps
//! its `componentId` and a map of `overrides`, variables and fill styles become the variable collections, prototype interactions are
//! kept verbatim, images become placeholders `fig:<hash>`, fonts are listed. Unknown fields are kept in `ext`; a field with a value
//! that does not fit goes to `ext` too, with a line in the report.
use super::document::{ImportedBoard, ImportedDoc};
use super::fnode::{self, Obj, get, get_opt, list, present, readable, str_of, string_of, string_or, to_num, truthy};
use super::instance::diff_instance;
use super::paint::{Names, hex_of, prepare_paint, prepare_text_styles, strip_paint};
use super::variables::convert_variables;
use crate::format::{limits, slug_of};
use crate::js;
use crate::model::*;
use crate::transform::{Affine, affine_inv, affine_mul, decompose_transform, parse_transform};
use indexmap::{IndexMap, IndexSet};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::f64::consts::PI;
use std::sync::LazyLock;

/// Frames nested deeper than this are not read.
pub(super) const MAX_IMPORT_DEPTH: usize = 200;
const EMBEDDED_FONTS: [&str; 1] = ["PT Sans"];
/// Figma fields that are derived or handled by name: never copied as they are.
const HANDLED: [&str; 23] = [
    "id", "name", "type", "children", "relativeTransform", "size", "absoluteBoundingBox", "absoluteRenderBounds", "rotation", "blendMode",
    "interactions", "reactions", "transitionNodeID", "transitionDuration", "transitionEasing", "overrides", "boundVariables", "styles",
    "componentId", "componentProperties", "visible", "locked", "opacity",
];

#[derive(Clone, Debug, Default)]
pub struct ImportOptions {
    /// Local variables of the file (Enterprise only).
    pub variables: Option<Value>,
    pub file_key: Option<String>,
    pub imported_at: Option<String>,
    /// Limit the import to these top-level node ids.
    pub only: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ImportIssue {
    pub node: String,
    pub field: String,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Default)]
pub struct Instances {
    pub total: usize,
    pub resolved: usize,
    pub external: usize,
}

#[derive(Clone, Debug, Default)]
pub struct ImportReport {
    pub boards: usize,
    pub nodes: usize,
    /// Fields kept in `ext` because Gora does not model them (a count per field name).
    pub ext_fields: IndexMap<String, usize>,
    pub issues: Vec<ImportIssue>,
    /// `fig:<hash>` image refs the document uses, without the prefix.
    pub image_refs: Vec<String>,
    pub fonts_used: Vec<String>,
    pub fonts_embedded: Vec<String>,
    pub fonts_substituted: Vec<String>,
    /// `(node, type)`
    pub unsupported: Vec<(String, String)>,
    pub instances: Instances,
    pub truncated: Vec<String>,
}

impl ImportReport {
    /// The report with the keys of the TypeScript object.
    pub fn to_value(&self) -> Value {
        let ext: Obj = self.ext_fields.iter().map(|(k, n)| (k.clone(), json!(n))).collect();
        json!({
            "boards": self.boards,
            "nodes": self.nodes,
            "extFields": ext,
            "issues": self.issues.iter().map(|i| json!({"node": i.node, "field": i.field, "message": i.message})).collect::<Vec<_>>(),
            "imageRefs": self.image_refs,
            "fonts": {"used": self.fonts_used, "embedded": self.fonts_embedded, "substituted": self.fonts_substituted},
            "unsupported": self.unsupported.iter().map(|(node, kind)| json!({"node": node, "type": kind})).collect::<Vec<_>>(),
            "instances": {"total": self.instances.total, "resolved": self.instances.resolved, "external": self.instances.external},
            "truncated": self.truncated,
        })
    }

    fn truncate(&mut self, what: &str) {
        if !self.truncated.iter().any(|t| t == what) {
            self.truncated.push(what.into());
        }
    }

    fn bump(&mut self, key: &str) {
        *self.ext_fields.entry(key.to_string()).or_insert(0) += 1;
    }
}

#[derive(Clone, Debug, Default)]
pub struct ImportResult {
    pub doc: ImportedDoc,
    pub report: ImportReport,
}

struct Ctx<'a> {
    report: ImportReport,
    names: Names,
    image_refs: Vec<String>,
    components: HashMap<String, &'a Value>,
    fonts: IndexSet<String>,
    seen: HashSet<String>,
}

struct Parent {
    x: f64,
    y: f64,
    node_type: NodeType,
    /// The node's own transform as the file gives it (a group's children are given in the group's parent space).
    transform: Option<Affine>,
    rotated: bool,
}

/// `m390`, `t800`, `web1200`.
pub fn device_of(w: f64) -> String {
    let kind = if w <= 600.0 { "m" } else if w <= 1024.0 { "t" } else { "web" };
    format!("{kind}{}", gora_jsval::number_to_string(js::round(w)))
}

fn collect_components<'a>(n: &'a Value, out: &mut HashMap<String, &'a Value>, depth: usize) {
    if !fnode::is_object(n) || depth > MAX_IMPORT_DEPTH {
        return;
    }
    if str_of(get(n, "type")) == Some("COMPONENT") {
        out.insert(string_of(get(n, "id")), n);
    }
    for c in list(get(n, "children")) {
        collect_components(c, out, depth + 1);
    }
}

fn meta_entry(id: &str, c: &Value, with_set: bool) -> Result<Value, String> {
    let c = readable(Some(c), "name")?;
    let mut out = Obj::new();
    out.insert("name".into(), Value::String(string_or(get(c, "name"), id)));
    for key in ["key", "description", "componentSetId"] {
        if (with_set || key != "componentSetId") && truthy(get(c, key)) {
            out.insert(key.into(), Value::String(string_of(get(c, key))));
        }
    }
    Ok(Value::Object(out))
}

/// Entries of `f.<key> ?? {}`.
fn section<'a>(file: &'a Value, key: &str) -> Vec<(String, &'a Value)> {
    present(get(file, key)).map(fnode::entries).unwrap_or_default()
}

pub fn import_figma_file(file: &Value, options: &ImportOptions) -> Result<ImportResult, String> {
    super::deep(|| import_file(file, options))
}

fn import_file(file: &Value, options: &ImportOptions) -> Result<ImportResult, String> {
    let (collections, variable_names) = convert_variables(options.variables.as_ref())?;
    let mut doc = ImportedDoc { variables: collections, ..ImportedDoc::default() };
    let file = readable(Some(file), "components")?;
    let mut ctx = Ctx { report: ImportReport::default(), names: Names { variables: variable_names, ..Names::default() }, image_refs: Vec::new(), components: HashMap::new(), fonts: IndexSet::new(), seen: HashSet::new() };
    let document = get(file, "document");
    if let Some(document) = document {
        collect_components(document, &mut ctx.components, 0);
    }
    let mut source = Obj::new();
    source.insert("fileKey".into(), Value::String(options.file_key.clone().unwrap_or_default()));
    for key in ["name", "version"] {
        if let Some(v) = get(file, key).filter(|v| js::truthy(v)) {
            source.insert(key.into(), v.clone());
        }
    }
    if let Some(at) = options.imported_at.as_ref().filter(|a| !a.is_empty()) {
        source.insert("importedAt".into(), Value::String(at.clone()));
    }
    doc.index.source = Some(Value::Object(source));
    for (key, with_set) in [("components", true), ("componentSets", false)] {
        for (id, c) in section(file, key) {
            let entry = meta_entry(&id, c, with_set)?;
            if id != "__proto__" {
                doc.components.insert(id, entry);
            }
        }
    }
    for (id, s) in section(file, "styles") {
        let s = readable(Some(s), "styleType")?;
        let Some(kind @ ("FILL" | "TEXT" | "EFFECT" | "GRID")) = str_of(get(s, "styleType")) else { continue };
        let mut out = Obj::new();
        out.insert("name".into(), Value::String(string_or(get(s, "name"), &id)));
        out.insert("styleType".into(), Value::String(kind.into()));
        for key in ["key", "description"] {
            if truthy(get(s, key)) {
                out.insert(key.into(), Value::String(string_of(get(s, key))));
            }
        }
        if id != "__proto__" {
            doc.styles.insert(id, Value::Object(out));
        }
    }
    let document = readable(document, "type")?;
    let pages: Vec<&Value> = if str_of(get(document, "type")) == Some("CANVAS") {
        vec![document]
    } else {
        list(get(document, "children")).iter().filter(|c| str_of(get(c, "type")) == Some("CANVAS")).collect()
    };
    let only: Option<HashSet<&str>> = (!options.only.is_empty()).then(|| options.only.iter().map(String::as_str).collect());
    let mut page_dirs: HashSet<String> = HashSet::new();
    for page in pages {
        let slug = slug_of(&string_or(get(page, "name"), "page"));
        let mut dir = slug.clone();
        let mut k = 2;
        while page_dirs.contains(&dir) {
            dir = format!("{slug}-{k}");
            k += 1;
        }
        page_dirs.insert(dir.clone());
        let mut info = PageInfo { id: string_of(get(page, "id")), name: string_or(get(page, "name"), "Page"), dir, ..PageInfo::default() };
        if truthy(get(page, "backgroundColor")) {
            info.background_color = hex_of(get(page, "backgroundColor"));
        }
        let starts = list(get(page, "flowStartingPoints"));
        if !starts.is_empty() {
            let points = starts.iter().map(|p| {
                let p = readable(Some(p), "nodeId")?;
                Ok(json!({"nodeId": string_of(get(p, "nodeId")), "name": string_or(get(p, "name"), "")}))
            });
            info.flow_starting_points = Some(points.collect::<Result<_, String>>()?);
        }
        info.prototype_device = get(page, "prototypeDevice").filter(|d| fnode::is_object(d)).cloned();
        for n in list(get(page, "children")) {
            consider(n, None, &info, only.as_ref(), &mut ctx, &mut doc.boards)?;
        }
        doc.index.pages.push(info);
    }
    let mut report = ctx.report;
    if !ctx.names.style_variables.is_empty() {
        doc.variables.push(json!({"id": "figma:styles", "name": "Styles", "defaultModeId": "default", "modes": [{"modeId": "default", "name": "Default"}], "variables": ctx.names.style_variables}));
    }
    report.boards = doc.boards.len();
    report.nodes = doc.boards.iter().map(|b| b.board.nodes.len()).sum();
    let mut used: Vec<String> = ctx.fonts.into_iter().collect();
    used.sort_by(|a, b| js::cmp_utf16(a, b));
    report.fonts_embedded = used.iter().filter(|u| EMBEDDED_FONTS.contains(&u.as_str())).cloned().collect();
    report.fonts_substituted = used.iter().filter(|u| !EMBEDDED_FONTS.contains(&u.as_str())).cloned().collect();
    report.fonts_used = used;
    let mut refs: Vec<String> = ctx.image_refs.into_iter().collect::<IndexSet<_>>().into_iter().collect();
    refs.sort_by(|a, b| js::cmp_utf16(a, b));
    report.image_refs = refs;
    Ok(ImportResult { doc, report })
}

fn consider<'a>(n: &'a Value, section: Option<&str>, page: &PageInfo, only: Option<&HashSet<&str>>, ctx: &mut Ctx<'a>, boards: &mut Vec<ImportedBoard>) -> Result<(), String> {
    if !fnode::is_object(n) {
        return Ok(());
    }
    if str_of(get(n, "type")) == Some("SECTION") {
        let name = string_or(get(n, "name"), "");
        for c in list(get(n, "children")) {
            consider(c, Some(&name), page, only, ctx, boards)?;
        }
        return Ok(());
    }
    if only.is_some_and(|only| !only.contains(string_of(get(n, "id")).as_str())) {
        return Ok(());
    }
    if boards.len() >= limits::BOARDS {
        ctx.report.truncate("boards");
        return Ok(());
    }
    boards.extend(convert_board(n, page, ctx, section)?);
    Ok(())
}

fn convert_board<'a>(top: &'a Value, page: &PageInfo, ctx: &mut Ctx<'a>, section: Option<&str>) -> Result<Option<ImportedBoard>, String> {
    let abs = get(top, "absoluteBoundingBox");
    let coordinate = |key: &str| present(get_opt(abs, key)).map_or(0.0, |v| to_num(Some(v)));
    let origin = (coordinate("x"), coordinate("y"));
    let mut out = ImportedBoard::default();
    if matches!(str_of(get(top, "type")), Some("FRAME" | "COMPONENT" | "COMPONENT_SET" | "INSTANCE")) {
        convert_node(top, None, None, origin, ctx, &mut out, 0)?;
    } else {
        // a loose node on the page: its own board, so every node lives in one
        let hundred = Value::from(100);
        let side = |abs_key: &str, size_key: &str| present(get_opt(abs, abs_key)).or_else(|| present(get_opt(get(top, "size"), size_key))).unwrap_or(&hundred).clone();
        let id = format!("{}~board", string_of(get(top, "id")));
        let mut node = Node::new(id.clone(), NodeType::Frame, string_or(get(top, "name"), "Loose"));
        for (field, value) in [(Field::W, side("width", "x")), (Field::H, side("height", "y"))] {
            match value.as_f64() {
                Some(n) if field == Field::W => node.w = Some(n),
                Some(n) => node.h = Some(n),
                None => out.loose.push((0, field, value)),
            }
        }
        node.clips_content = Some(false);
        node.ext = Some(Obj::from_iter([("syntheticBoard".to_string(), Value::Bool(true))]));
        out.board.nodes.push(node);
        let parent = Parent { x: origin.0, y: origin.1, node_type: NodeType::Frame, transform: None, rotated: false };
        convert_node(top, Some(&id), Some(&parent), origin, ctx, &mut out, 0)?;
    }
    let Some(root) = out.board.nodes.first() else { return Ok(None) };
    let width = out.loose.iter().find(|l| l.0 == 0 && l.1 == Field::W).map_or_else(|| root.w.unwrap_or(0.0), |l| to_num(Some(&l.2)));
    let at = |key: &str| js::round(coordinate(key) * 100.0) / 100.0;
    out.board.header = BoardHeader {
        id: root.id.clone(),
        name: root.name.clone(),
        page: page.id.clone(),
        x: at("x"),
        y: at("y"),
        dev: Some(device_of(width)),
        section: section.filter(|s| !s.is_empty()).map(str::to_string),
        ..BoardHeader::default()
    };
    Ok(Some(out))
}

/// `Math.round(n * scale) / scale`
fn rounded(n: f64, scale: f64) -> f64 {
    js::round(n * scale) / scale
}

fn convert_node<'a>(f: &'a Value, parent_id: Option<&str>, parent: Option<&Parent>, origin: (f64, f64), ctx: &mut Ctx<'a>, out: &mut ImportedBoard, depth: usize) -> Result<(), String> {
    if !fnode::is_object(f) {
        return Ok(());
    }
    if depth > MAX_IMPORT_DEPTH {
        ctx.report.truncate("depth");
        return Ok(());
    }
    if out.board.nodes.len() >= limits::NODES {
        ctx.report.truncate("nodes");
        return Ok(());
    }
    let index = out.board.nodes.len();
    let id = string_of(get(f, "id"));
    let kind = string_of(get(f, "type"));
    let node_type = NodeType::from_str(&kind).unwrap_or(NodeType::Unsupported);
    let node_id = if ctx.seen.contains(&id) { format!("{id}~{}", ctx.seen.len()) } else { id.clone() };
    let name = fnode::js_slice(&string_or(get(f, "name"), &id), 400);
    let mut node = Node::new(node_id, node_type, name);
    ctx.seen.insert(id.clone());
    node.p = parent_id.map(str::to_string);
    let mut ext = Obj::new();
    if node_type == NodeType::Unsupported {
        ext.insert("_type".into(), Value::String(kind.clone()));
        ctx.report.unsupported.push((id.clone(), kind));
    }
    let abs = get(f, "absoluteBoundingBox");
    // size
    let side = |size_key: &str, abs_key: &str| present(get_opt(get(f, "size"), size_key)).or_else(|| get_opt(abs, abs_key)).and_then(Value::as_f64);
    node.w = side("x", "width");
    node.h = side("y", "height");
    // position and rotation: x/y are the node's origin (top-left before rotation) in its parent's space
    let transform = get(f, "relativeTransform").and_then(parse_transform);
    let (mut x, mut y, mut rotation) = (0.0, 0.0, 0.0);
    let mut flip = None;
    let abs_box = abs.filter(|a| js::truthy(a));
    // the root has no parent; so has no other node
    if let Some(parent) = parent {
        let group_parent = matches!(parent.node_type, NodeType::Group | NodeType::BooleanOperation);
        if let Some(t) = transform {
            // children of a group are given in the group's parent space: into the group's own (turned) space
            let d = decompose_transform(match parent.transform.filter(|_| group_parent) {
                Some(group) => affine_mul(affine_inv(group), t),
                None => t,
            });
            (x, y, rotation, flip) = (d.x, d.y, d.rotation, d.flip);
        } else if let Some(r) = get(f, "rotation").and_then(Value::as_f64) {
            rotation = (r * 180.0) / PI;
        }
        // an unrotated node under an unrotated parent with both boxes: the boxes are what Figma drew
        if let Some(abs) = abs_box {
            let still = !turned(rotation) && flip.is_none() && !parent.rotated;
            if still || transform.is_none() {
                x = to_num(get(abs, "x")) - parent.x;
                y = to_num(get(abs, "y")) - parent.y;
            }
        }
        node.x = Some(rounded(x, 1e4));
        node.y = Some(rounded(y, 1e4));
        if turned(rotation) {
            node.rotation = Some(rounded(rotation, 1e4));
        }
        node.flip = flip;
    } else {
        node.x = Some(0.0);
        node.y = Some(0.0);
    }
    if get(f, "visible") == Some(&Value::Bool(false)) {
        node.visible = Some(false);
    }
    if get(f, "locked") == Some(&Value::Bool(true)) {
        node.locked = Some(true);
    }
    node.opacity = get(f, "opacity").and_then(Value::as_f64).filter(|o| *o != 1.0);
    if let Some(mode) = str_of(get(f, "blendMode")).filter(|m| *m != "PASS_THROUGH" && *m != "NORMAL") {
        match BlendMode::from_str(mode) {
            Some(m) => node.blend_mode = Some(m),
            None => out.loose.push((index, Field::BlendMode, Value::String(mode.into()))),
        }
    }
    if let Some(abs) = abs_box {
        let mut b = Obj::new();
        b.insert("x".into(), Value::from(rounded(to_num(get(abs, "x")) - origin.0, 1e3)));
        b.insert("y".into(), Value::from(rounded(to_num(get(abs, "y")) - origin.1, 1e3)));
        for (key, from) in [("w", "width"), ("h", "height")] {
            if let Some(v) = get(abs, from) {
                b.insert(key.into(), v.clone());
            }
        }
        ext.insert("figmaBox".into(), Value::Object(b));
    }
    if let Some(v) = get(f, "overrides") {
        ext.insert("_overriddenFields".into(), v.clone());
    }
    if let Some(v) = get(f, "boundVariables") {
        ext.insert("boundVariables".into(), v.clone());
    }
    let styles = get(f, "styles").filter(|s| js::truthy(s));
    if let Some(v) = styles {
        ext.insert("styles".into(), v.clone());
    }
    // generic fields through the registry
    let bound = present(get(f, "boundVariables"));
    for (key, v) in fnode::entries(f) {
        if HANDLED.contains(&key.as_str()) || key == "__proto__" {
            continue;
        }
        let Some(field) = Field::from_name(&key).filter(|f| !matches!(f, Field::Gora | Field::Ext | Field::X | Field::Y | Field::W | Field::H)) else {
            ext.insert(key.clone(), v.clone());
            ctx.report.bump(&key);
            continue;
        };
        let value = match field {
            Field::Fills | Field::Strokes => fnode::map_list(Some(v), "v").and_then(|items| {
                let (list_key, style_key) = if field == Field::Fills { ("fills", "fill") } else { ("strokes", "stroke") };
                let aliases = get_opt(bound, list_key);
                let style = get_opt(styles, style_key);
                items.iter().enumerate().map(|(i, p)| prepare_paint(p, &mut ctx.names, &mut ctx.image_refs, present(get_opt(aliases, &i.to_string())), style, i)).collect::<Result<Vec<_>, _>>().map(Value::Array)
            }),
            Field::Effects => fnode::map_list(Some(v), "v").map(|items| Value::Array(items.iter().map(|p| Value::Object(strip_paint(p))).collect())),
            Field::Style => prepare_text_styles(false, v, &mut ctx.names, &mut ctx.image_refs),
            Field::StyleOverrideTable => prepare_text_styles(true, v, &mut ctx.names, &mut ctx.image_refs),
            _ => Ok(v.clone()),
        };
        match value.and_then(|value| parse_field(field, &value)) {
            Ok(parsed) => node.set(parsed),
            Err(message) => {
                // a value of the wrong shape: kept as it is in `ext`, said in the report
                ext.insert(key.clone(), v.clone());
                ctx.report.issues.push(ImportIssue { node: id.clone(), field: key.clone(), message });
                ctx.report.bump(&key);
            }
        }
    }
    if node_type == NodeType::Text {
        fonts_of(f, &mut ctx.fonts)?;
    }
    // prototype
    let interactions = prototype_of(f)?;
    if !interactions.is_empty() {
        set_or_keep(&mut node, out, index, Field::Interactions, Value::Array(interactions));
    }
    // components
    if node_type == NodeType::Component && parent.is_some_and(|p| p.node_type == NodeType::ComponentSet) {
        let properties = variant_props_of(&string_or(get(f, "name"), ""));
        if !properties.is_empty() {
            node.variant_properties = Some(properties);
        }
    }
    let component_id = str_of(get(f, "componentId"));
    if node_type == NodeType::Instance {
        ctx.report.instances.total += 1;
        if let Some(c) = component_id {
            node.component_id = Some(c.to_string());
        }
        if let Some(properties) = get(f, "componentProperties").filter(|p| js::truthy(p)) {
            set_or_keep(&mut node, out, index, Field::ComponentProperties, properties.clone());
        }
    }
    // register the node
    if !ext.is_empty() {
        node.ext = Some(ext);
    }
    let rotated = turned(rotation) || flip.is_some() || parent.is_some_and(|p| p.rotated);
    let coordinate = |key: &str, of_parent: f64| present(get_opt(abs, key)).map_or(of_parent, |v| to_num(Some(v)));
    let own = Parent { x: coordinate("x", parent.map_or(0.0, |p| p.x)), y: coordinate("y", parent.map_or(0.0, |p| p.y)), node_type, transform, rotated };
    let own_id = node.id.clone();
    out.board.nodes.push(node);
    // an instance keeps no expanded children when its component is in the file: the difference is its `overrides`
    if node_type == NodeType::Instance
        && let Some(component_id) = component_id
    {
        if let Some(component) = ctx.components.get(component_id).copied() {
            ctx.report.instances.resolved += 1;
            let overrides = diff_instance(f, component, &ctx.components, &mut ctx.names, &mut ctx.image_refs);
            if !overrides.is_empty()
                && let Some(n) = out.board.nodes.get_mut(index)
            {
                n.overrides = Some(overrides);
            }
            return Ok(());
        }
        ctx.report.instances.external += 1;
    }
    for c in list(get(f, "children")) {
        convert_node(c, Some(&own_id), Some(&own), origin, ctx, out, depth + 1)?;
    }
    Ok(())
}

/// `!!rotation`
fn turned(rotation: f64) -> bool {
    rotation != 0.0 && !rotation.is_nan()
}

/// A value the TypeScript assigns without checking: typed when the schema takes it, else kept beside the node.
fn set_or_keep(node: &mut Node, out: &mut ImportedBoard, index: usize, field: Field, value: Value) {
    match parse_field(field, &value) {
        Ok(parsed) => node.set(parsed),
        Err(_) => out.loose.push((index, field, value)),
    }
}

fn fonts_of(f: &Value, fonts: &mut IndexSet<String>) -> Result<(), String> {
    let mut add = |v: Option<&Value>| {
        if truthy(v) {
            fonts.insert(string_of(v));
        }
    };
    add(get_opt(get(f, "style"), "fontFamily"));
    if truthy(get(f, "characterStyleOverrides"))
        && let Some(table) = get(f, "styleOverrideTable").filter(|t| js::truthy(t))
    {
        for (_, s) in fnode::entries(table) {
            add(get(readable(Some(s), "fontFamily")?, "fontFamily"));
        }
    }
    Ok(())
}

static VARIANT: LazyLock<Regex> = LazyLock::new(|| {
    let pattern = r"^\s*([^=]+?)\s*=\s*([^\n\r\u{2028}\u{2029}]+?)\s*$".replace(r"\s", js::SPACE_CLASS);
    Regex::new(&pattern).expect("a constant pattern")
});

fn variant_props_of(name: &str) -> IndexMap<String, String> {
    let mut out = IndexMap::new();
    for part in name.split(',') {
        if let Some(m) = VARIANT.captures(part)
            && let (Some(key), Some(value)) = (m.get(1), m.get(2))
            && key.as_str() != "__proto__"
        {
            out.insert(key.as_str().to_string(), value.as_str().to_string());
        }
    }
    out
}

fn prototype_of(f: &Value) -> Result<Vec<Value>, String> {
    let mut out = Vec::new();
    let list_of = get(f, "interactions").and_then(Value::as_array).or_else(|| get(f, "reactions").and_then(Value::as_array));
    for i in list_of.into_iter().flatten() {
        let i = readable(Some(i), "actions")?;
        let actions: Vec<Value> = match get(i, "actions").and_then(Value::as_array) {
            Some(a) => a.clone(),
            None => get(i, "action").filter(|a| js::truthy(a)).cloned().into_iter().collect(),
        };
        let mut o = Obj::new();
        o.insert("trigger".into(), get(i, "trigger").cloned().unwrap_or(Value::Null));
        if !actions.is_empty() {
            o.insert("actions".into(), Value::Array(actions));
        }
        out.push(Value::Object(o));
    }
    if out.is_empty()
        && let Some(destination) = str_of(get(f, "transitionNodeID"))
    {
        let transition = match get(f, "transitionDuration") {
            Some(duration) => json!({"type": "DISSOLVE", "duration": to_num(Some(duration)), "easing": {"type": string_or(get(f, "transitionEasing"), "EASE_OUT")}}),
            None => Value::Null,
        };
        out.push(json!({"trigger": {"type": "ON_CLICK"}, "actions": [{"type": "NODE", "destinationId": destination, "navigation": "NAVIGATE", "transition": transition}]}));
    }
    Ok(out)
}
