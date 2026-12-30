//! The Gora kit: ready components an agent places with one line (`kit/**`). Two kinds: components (a COMPONENT on the page `kit`,
//! placed as an INSTANCE) and macros (lines that expand into plain frames).
mod catalog;
mod macros;
mod showcase;
pub mod texts;

use crate::compact::{CompHit, CompHook, CompPrinted, ExpandCtx, ExpandOptions, SceneParent, SceneRefs, expand_scene};
use crate::model::{Board, BoardHeader, CanvasDocument, Node, NodeType, PageInfo};
use crate::render::CANVAS_ICONS;
use indexmap::{IndexMap, IndexSet};
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::sync::Arc;

pub use catalog::{KitCatalog, KitWords, kit_catalog};
pub use macros::MACRO_NAMES;
pub use showcase::{add_kit_showcase, kit_showcase_boards};
pub use texts::{KIT_SHOWCASE, KIT_USAGE};

pub fn kit_page() -> PageInfo {
    PageInfo { id: "kit".into(), name: "Компоненты Gora".into(), dir: "kit".into(), background_color: None, flow_starting_points: None, prototype_device: None }
}
const KIT_PAGE_ID: &str = "kit";

#[derive(Clone, Copy)]
enum Set {
    /// The characters of the child.
    Text,
    /// The same, and the hidden child is shown.
    Shown,
    /// Characters in a colour of their own.
    Colored(&'static str),
    /// Characters, read back only while the fills are untouched.
    Placeholder,
}

struct Prop {
    name: &'static str,
    child: &'static str,
    set: Set,
}

impl Prop {
    /// Overrides of the child for a value.
    fn set(&self, v: &str) -> Map<String, Value> {
        let mut out = Map::new();
        out.insert("characters".into(), v.into());
        match self.set {
            Set::Shown => drop(out.insert("visible".into(), true.into())),
            Set::Colored(color) => drop(out.insert("fills".into(), solid(color))),
            Set::Text | Set::Placeholder => {}
        }
        out
    }

    /// The value back from the overrides (`None`: this prop is not set).
    fn get(&self, o: &Map<String, Value>) -> Option<String> {
        let chars = o.get("characters").and_then(Value::as_str)?;
        let holds = match self.set {
            Set::Text => true,
            // only an Input's error asks whether it is shown
            Set::Shown => self.name != "error" || o.get("visible") == Some(&Value::Bool(true)),
            Set::Colored(color) => o.get("fills").is_some_and(|f| crate::json::stringify(f) == crate::json::stringify(&solid(color))),
            Set::Placeholder => !o.contains_key("fills"),
        };
        holds.then(|| chars.to_string())
    }
}

fn solid(color: &str) -> Value {
    json!([{ "type": "SOLID", "color": color }])
}

struct Entry {
    id: &'static str,
    name: &'static str,
    /// `(key, value, chosen by a flag)`: `kind=secondary` or the flag `on`.
    variant: Option<(&'static str, &'static str, bool)>,
    scene: fn() -> String,
    props: &'static [Prop],
    /// `gora.role` of the instance (an instance does not inherit it from the component).
    role: Option<&'static str>,
    /// The instance fills the width of its parent unless `w=` says otherwise.
    wide: bool,
}

fn button_scene(id: &str, fill: &str, stroke: &str, color: &str) -> String {
    let stroke = if stroke.is_empty() { String::new() } else { format!(" stroke={stroke}") };
    format!(
        "component #{id} n={} row jc=center ai=center gap=8 pad=0,20 w=hug h=48 r=12 fill={fill}{stroke}\n  text #{id}.label n=label \"Кнопка\" font=\"PT Sans\"/700/16 c={color}",
        &id[4..]
    )
}

const fn prop(name: &'static str, child: &'static str, set: Set) -> Prop {
    Prop { name, child, set }
}

macro_rules! button {
    ($id:literal, $variant:expr, $fill:literal, $stroke:literal, $color:literal) => {
        Entry {
            id: $id,
            name: "Button",
            variant: $variant,
            scene: || button_scene($id, $fill, $stroke, $color),
            props: &[prop("label", concat!($id, ".label"), Set::Text)],
            role: Some("button"),
            wide: false,
        }
    };
}

static ENTRIES: [Entry; 12] = [
    button!("kit:Button", None, "$accent", "", "$accentFg"),
    button!("kit:Button-secondary", Some(("kind", "secondary", false)), "$surface", "$border/1/in", "$fg"),
    button!("kit:Button-ghost", Some(("kind", "ghost", false)), "none", "", "$accent"),
    button!("kit:Button-danger", Some(("kind", "danger", false)), "$danger", "", "$accentFg"),
    Entry {
        id: "kit:Input",
        name: "Input",
        variant: None,
        scene: || {
            r#"component #kit:Input n=Input col gap=6 w=358 h=hug
  text #kit:Input.label n=label "Поле" font="PT Sans"/400/14 c=$muted
  row #kit:Input.field n=field ai=center pad=0,16 w=fill h=48 r=12 fill=$bg stroke=$border/1/in
    text #kit:Input.value n=value "Введите" font="PT Sans"/400/16 c=$muted
  text #kit:Input.hint n=hint hide "Подсказка" font="PT Sans"/400/13 c=$danger"#
                .into()
        },
        props: &[
            prop("label", "kit:Input.label", Set::Text),
            prop("value", "kit:Input.value", Set::Colored("$fg")),
            prop("placeholder", "kit:Input.value", Set::Placeholder),
            prop("error", "kit:Input.hint", Set::Shown),
        ],
        role: Some("input"),
        wide: true,
    },
    Entry {
        id: "kit:Chip",
        name: "Chip",
        variant: None,
        scene: || "component #kit:Chip n=Chip row jc=center ai=center pad=0,14 w=hug h=36 r=18 fill=$surface stroke=$border/1/in\n  text #kit:Chip.label n=label \"Метка\" font=\"PT Sans\"/400/14 c=$fg".into(),
        props: &[prop("label", "kit:Chip.label", Set::Text)],
        role: Some("chip"),
        wide: false,
    },
    Entry {
        id: "kit:Chip-on",
        name: "Chip",
        variant: Some(("on", "on", true)),
        scene: || "component #kit:Chip-on n=Chip-on row jc=center ai=center pad=0,14 w=hug h=36 r=18 fill=$accent\n  text #kit:Chip-on.label n=label \"Метка\" font=\"PT Sans\"/700/14 c=$accentFg".into(),
        props: &[prop("label", "kit:Chip-on.label", Set::Text)],
        role: Some("chip"),
        wide: false,
    },
    Entry {
        id: "kit:ListRow",
        name: "ListRow",
        variant: None,
        scene: || {
            r#"component #kit:ListRow n=ListRow row ai=center gap=12 pad=12,16 w=358 h=hug minh=64 r=16 fill=$bg stroke=$border/1/in
  col #kit:ListRow.text n=text gap=2 w=fill h=hug
    text #kit:ListRow.title n=title "Заголовок" font="PT Sans"/700/16 c=$fg
    text #kit:ListRow.sub n=sub hide "Подпись" font="PT Sans"/400/14 c=$muted
  text #kit:ListRow.meta n=meta hide "Справа" font="PT Sans"/700/16 c=$fg
  frame #kit:ListRow.chev n=chevron 20x20 icon=chevron-right stroke=$muted"#
                .into()
        },
        props: &[prop("title", "kit:ListRow.title", Set::Text), prop("sub", "kit:ListRow.sub", Set::Shown), prop("meta", "kit:ListRow.meta", Set::Shown)],
        role: Some("link"),
        wide: true,
    },
    Entry {
        id: "kit:Badge",
        name: "Badge",
        variant: None,
        scene: || "component #kit:Badge n=Badge row jc=center ai=center pad=0,8 w=hug h=20 r=10 fill=$accent\n  text #kit:Badge.label n=label \"1\" font=\"PT Sans\"/700/12 c=$accentFg".into(),
        props: &[prop("label", "kit:Badge.label", Set::Text)],
        role: None,
        wide: false,
    },
    Entry { id: "kit:Divider", name: "Divider", variant: None, scene: || "component #kit:Divider n=Divider 358x1 fill=$border".into(), props: &[], role: None, wide: true },
    Entry {
        id: "kit:Avatar",
        name: "Avatar",
        variant: None,
        scene: || "component #kit:Avatar n=Avatar row jc=center ai=center 40x40 r=20 fill=$accent\n  text #kit:Avatar.label n=label \"А\" font=\"PT Sans\"/700/16 c=$accentFg".into(),
        props: &[prop("label", "kit:Avatar.label", Set::Text), prop("text", "kit:Avatar.label", Set::Text)],
        role: None,
        wide: false,
    },
    Entry { id: "kit:Icon", name: "Icon", variant: None, scene: || "component #kit:Icon n=Icon 24x24 icon=star stroke=$fg".into(), props: &[], role: None, wide: false },
];

pub const KIT_COMPONENT_NAMES: [&str; 8] = ["Button", "Input", "Chip", "ListRow", "Badge", "Divider", "Avatar", "Icon"];
pub const KIT_MACRO_NAMES: [&str; 31] = MACRO_NAMES;

/// The one-line list of the kit for the tool's error hints; the full catalog is [`kit_catalog`].
pub fn kit_help() -> String {
    format!("{} Icon (comp <Name> \"text\" key=value ...; get format:kit lists the keys and states)", MACRO_NAMES.join(" "))
}

fn entry(id: &str) -> Option<&'static Entry> {
    ENTRIES.iter().find(|e| e.id == id)
}

pub fn is_kit_id(id: Option<&str>) -> bool {
    id.is_some_and(|id| entry(id).is_some())
}

/// The keys of the call of a kit macro (for `set`), or `None` when `name` is no macro.
pub fn kit_prop_keys(name: &str) -> Option<Vec<&'static str>> {
    let m = macros::macro_of(&name.to_lowercase())?;
    Some(m.reads.iter().copied().chain(["text", "label", "title"]).collect())
}

/// A component of the document, for `comp <Name>`.
#[derive(Clone, Debug, PartialEq)]
pub struct UserComponent {
    pub id: String,
    pub name: String,
    /// Children by lower-case name: `(id, type)`.
    pub kids: IndexMap<String, (String, NodeType)>,
}

pub trait CompLookup {
    /// A component by name or id.
    fn find(&self, name_or_id: &str) -> Option<UserComponent>;
}

/// No components besides the kit.
pub struct NoComponents;
impl CompLookup for NoComponents {
    fn find(&self, _: &str) -> Option<UserComponent> {
        None
    }
}

/// The hook of `comp <Name> ...`: kit macros, kit components, then the document's own.
pub struct KitHook<L>(pub L);

fn merge(overrides: &mut IndexMap<String, Map<String, Value>>, child: &str, fields: Map<String, Value>) {
    overrides.entry(child.to_string()).or_default().extend(fields);
}

impl<L: CompLookup> CompHook for KitHook<L> {
    fn comp(&self, name: &str, kvs: &[(String, String)], flags: &IndexSet<String>, _parent: Option<SceneParent>) -> Option<CompHit> {
        let lname = name.to_lowercase();
        if let Some(m) = macros::macro_of(&lname) {
            return Some(match (m.build)(&macros::Args::new(kvs, flags)) {
                Ok(scene) => CompHit::Macro { scene, drop: m.reads.to_vec() },
                Err((error, hint)) => CompHit::Error { message: format!("{name}: {error}"), hint },
            });
        }
        let kv: IndexMap<String, &str> = kvs.iter().map(|(k, v)| (k.to_lowercase(), v.as_str())).collect();
        let kit: Vec<&Entry> = ENTRIES.iter().filter(|e| e.name.to_lowercase() == lname).collect();
        if let Some(first) = kit.first() {
            // the variant: `kind=` value, or a flag
            let wanted = kv.get("kind").map(|k| k.to_lowercase());
            let mut chosen = kit.iter().find(|e| e.variant.is_none()).unwrap_or(first);
            let hit = kit.iter().find(|e| e.variant.is_some_and(|(key, value, flag)| if flag { flags.contains(key) } else { wanted.as_deref() == Some(value) }));
            let kinds: Vec<&str> = kit.iter().filter_map(|e| e.variant.filter(|v| !v.2).map(|v| v.1)).collect();
            if let Some(w) = wanted.as_deref().filter(|w| !w.is_empty())
                && hit.is_none()
                && !kinds.is_empty()
            {
                return Some(CompHit::Error { message: format!("{name}: kind={w} does not exist"), hint: Some(format!("kinds: {} (or none for the default)", kinds.join(", "))) });
            }
            if let Some(hit) = hit {
                chosen = hit;
            }
            let mut overrides = IndexMap::new();
            let mut rest = Vec::new();
            let mut own = Map::new();
            let mut sized_w = false;
            for (k, v) in kvs {
                let kl = k.to_lowercase();
                if kl == "kind" || kl == "_" {
                    continue; // the positional text: an Icon has none
                }
                // aliases: a button's `text`/`title` is its label
                let alias = if chosen.name == "Button" && (kl == "text" || kl == "title") { "label" } else { &kl };
                if let Some(p) = chosen.props.iter().find(|p| p.name == alias) {
                    merge(&mut overrides, p.child, p.set(v));
                    continue;
                }
                if chosen.name == "Icon" && kl == "c" {
                    own.insert("strokes".into(), solid(v));
                    continue;
                }
                if chosen.name == "Icon" && kl == "size" {
                    let n = crate::compact::number_value(v);
                    own.insert("w".into(), n.clone());
                    own.insert("h".into(), n);
                    continue;
                }
                sized_w |= kl == "w";
                rest.push((k.clone(), v.clone()));
            }
            // an Input with an error draws its field in the danger colour
            if overrides.contains_key("kit:Input.hint") {
                let mut field = Map::new();
                field.insert("strokes".into(), solid("$danger"));
                overrides.insert("kit:Input.field".into(), field);
            }
            if chosen.name == "Icon" && !kv.contains_key("icon") {
                let names = CANVAS_ICONS.iter().map(|i| i.0).collect::<Vec<_>>().join(" ");
                return Some(CompHit::Error { message: "Icon needs icon=<name>".into(), hint: Some(format!("icons: {names}")) });
            }
            if let Some(role) = chosen.role {
                own.insert("gora".into(), json!({ "role": role }));
            }
            if chosen.wide && !sized_w && !flags.contains("grow") {
                own.insert("layoutSizingHorizontal".into(), "FILL".into());
            }
            return Some(CompHit::Instance { component_id: chosen.id.into(), overrides, rest, own });
        }
        let user = self.0.find(name)?;
        // a component of the document: a prop named like a child text sets that text
        let mut overrides = IndexMap::new();
        let mut rest = Vec::new();
        for (k, v) in kvs {
            match user.kids.get(&k.to_lowercase()) {
                Some((id, NodeType::Text)) => {
                    let mut fields = Map::new();
                    fields.insert("characters".into(), v.as_str().into());
                    merge(&mut overrides, id, fields);
                }
                _ => rest.push((k.clone(), v.clone())),
            }
        }
        Some(CompHit::Instance { component_id: user.id, overrides, rest, own: Map::new() })
    }
}

/// Names of the document's components, for printing instances.
pub trait CompNames {
    fn name_of(&self, component_id: &str) -> Option<String>;
    fn child_name(&self, component_id: &str, child_id: &str) -> Option<String>;
}

/// The inverse for printing: an instance as `comp <Name> prop=value ...`, or `None` when its overrides are not props.
pub fn comp_print(names: &dyn CompNames, n: &Node) -> Option<CompPrinted> {
    let id = n.component_id.as_deref().filter(|i| !i.is_empty())?;
    let empty = IndexMap::new();
    let overrides = n.overrides.as_ref().unwrap_or(&empty);
    let mut kvs: Vec<(String, String)> = Vec::new();
    if let Some(e) = entry(id) {
        let mut flags = Vec::new();
        match e.variant {
            Some((key, _, true)) => flags.push(key.to_string()),
            Some((key, value, false)) => kvs.push((key.into(), value.into())),
            None => {}
        }
        for p in e.props.iter().filter(|p| p.name != "text") {
            if let Some(v) = overrides.get(p.child).and_then(|o| p.get(o)) {
                kvs.push((p.name.into(), v));
            }
        }
        return Some(CompPrinted { name: e.name.into(), kvs, flags });
    }
    let name = names.name_of(id).filter(|n| !n.is_empty())?;
    let mut keys: Vec<&String> = overrides.keys().collect();
    // `Object.entries`: integer-like keys first
    keys.sort_by_key(|k| if crate::json::is_index(k) { k.parse::<u64>().unwrap_or(u64::MAX) } else { u64::MAX });
    for child in keys {
        let child_name = names.child_name(id, child).filter(|c| !c.is_empty());
        if let (Some(cn), Some(chars)) = (child_name, overrides[child].get("characters").and_then(Value::as_str)) {
            kvs.push((cn.to_lowercase(), chars.into()));
        }
    }
    Some(CompPrinted { name, kvs, flags: Vec::new() })
}

/// The ids of kit components the nodes use.
pub fn kit_ids_used<'a>(nodes: impl IntoIterator<Item = &'a Node>) -> Vec<String> {
    let mut seen = HashSet::new();
    nodes
        .into_iter()
        .filter(|n| n.node_type == NodeType::Instance)
        .filter_map(|n| n.component_id.as_deref())
        .filter(|id| entry(id).is_some() && seen.insert(*id))
        .map(str::to_string)
        .collect()
}

/// Ids of a kit component's own expansion.
struct KitIds<'a>(&'a str);
impl SceneRefs for KitIds<'_> {}
impl ExpandCtx for KitIds<'_> {
    fn new_id(&mut self, prefix: &str) -> String {
        format!("{}.{prefix}", self.0)
    }
    fn claim_id(&mut self, id: &str) -> String {
        id.into()
    }
}

/// Writes the kit components that are missing into the document (page `kit`, one board each). Returns the board ids added.
pub fn ensure_kit(doc: &mut CanvasDocument, ids: &[String]) -> Result<Vec<String>, String> {
    let mut have: HashSet<String> = doc.boards.iter().flat_map(|b| b.nodes.iter().map(|n| n.id.clone())).collect();
    let mut added = Vec::new();
    for id in ids {
        let Some(e) = entry(id) else { continue };
        if have.contains(id) {
            continue;
        }
        let r = expand_scene(&(e.scene)(), &mut KitIds(id), ExpandOptions::default());
        if !r.errors.is_empty() || r.nodes.is_empty() {
            let why = r.errors.first().map_or("empty", |e| e.message.as_str());
            return Err(format!("kit component {id} does not expand: {why}"));
        }
        let mut nodes = r.nodes;
        for n in nodes.iter_mut().filter(|n| n.id == *id) {
            n.clips_content = Some(false);
        }
        if !doc.index.pages.iter().any(|p| p.id == KIT_PAGE_ID) {
            doc.index.pages.push(kit_page());
        }
        let y = doc
            .boards
            .iter()
            .filter(|b| b.header.page == KIT_PAGE_ID)
            .fold(0.0, |m, b| crate::js::max(m, b.header.y + b.nodes.first().and_then(|n| n.h).unwrap_or(100.0) + 60.0));
        let name = match e.variant {
            Some((_, value, _)) => format!("Kit/{} ({value})", e.name),
            None => format!("Kit/{}", e.name),
        };
        have.extend(nodes.iter().map(|n| n.id.clone()));
        doc.boards.push(Arc::new(Board { header: BoardHeader { id: id.clone(), name, page: KIT_PAGE_ID.into(), x: 0.0, y, screen: None, dev: None, section: None, status: None, qa: None }, nodes }));
        doc.components.insert(id.clone(), json!({ "name": e.name, "description": "Gora kit" }));
        added.push(id.clone());
    }
    Ok(added)
}
