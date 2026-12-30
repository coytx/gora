//! `RNode` (the one renderer's tree) to JSX with Tailwind classes. The tree already carries every decision about Figma's layout; this
//! keeps the structure, spells the CSS as classes and adds what a design does not draw: instances become component calls, bound
//! nodes become data and handlers, text of a component becomes its props.
use crate::CodegenError;
use crate::bindings::{ActionUse, DataKind, DataUse, Endpoint, action_name_of, parse_endpoint, resource_of};
use crate::components::Registry;
use crate::css_tw::{PLACEMENT_PROPS, TokenHints, classes_of};
use crate::jsx::{class_attr, indent, is_dotted_identifier, is_identifier, jsx_attr_name, jsx_text, quote};
use gora_canvas::render::{CANVAS_FONT, Child, RNode, Tag};
use gora_canvas::{BindValue, Node, NodeType, PaintType};
use indexmap::{IndexMap, IndexSet};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::{BTreeSet, HashMap};

/// The emitter walks the tree by recursion; a drawing nested deeper than this is refused instead of overflowing the stack.
const MAX_NESTING: usize = 600;

pub(crate) fn check_nesting(root: &RNode) -> Result<(), CodegenError> {
    let mut stack = vec![(root, 0usize)];
    while let Some((n, depth)) = stack.pop() {
        if depth > MAX_NESTING {
            return Err(CodegenError::TooDeep);
        }
        stack.extend(elements(n).map(|c| (c, depth + 1)));
    }
    Ok(())
}

/// What every screen and component of one generation shares.
pub(crate) struct Ctx<'c> {
    /// Variable name to the token class part (`color/surface` to `surface`).
    pub tokens: &'c HashMap<String, String>,
    /// Write `data-gora-node` on every element (the acceptance build only).
    pub node_ids: bool,
    pub warnings: Vec<String>,
    pub fonts: IndexSet<String>,
    /// `media/<hash>.<ext>` refs the markup uses.
    pub media: IndexSet<String>,
    pub route_of: &'c dyn Fn(&str) -> Option<String>,
    /// The screen a board (by board id and by root id) is linked to: Figma prototype links name a board.
    pub board_screen: &'c HashMap<String, String>,
}

#[derive(Clone, Copy, Default)]
pub(crate) struct Flags {
    pub data: bool,
    pub actions: bool,
    pub go: bool,
}

pub(crate) type Row = IndexMap<String, String>;

/// Sample data the frame shows (the fixtures file).
pub(crate) enum Sample {
    Rows(Vec<Row>),
    Object(Row),
}

impl Sample {
    pub(crate) fn to_value(&self) -> Value {
        let object = |r: &Row| Value::Object(r.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect());
        match self {
            Sample::Rows(rows) => Value::Array(rows.iter().map(object).collect()),
            Sample::Object(row) => object(row),
        }
    }
}

/// What one screen (or one component file) collects.
#[derive(Default)]
pub(crate) struct Env {
    /// Component names used (their import lines).
    pub uses: BTreeSet<String>,
    pub data: IndexMap<String, DataUse>,
    pub actions: IndexMap<String, ActionUse>,
    pub samples: IndexMap<String, Sample>,
    pub flags: Flags,
}

#[derive(Clone, Copy)]
pub(crate) struct Scope<'a> {
    /// The resolved nodes of the tree by their `data-id`.
    pub by_id: &'a HashMap<&'a str, &'a Node>,
    /// Inside a component body: ids are derived from the `gid` prop.
    pub in_component: bool,
    /// TEXT node id to the prop that holds its text (component bodies).
    pub slots: Option<&'a HashMap<&'a str, &'a str>>,
    /// Inside a list row: TEXT node id to the row field.
    pub row: Option<&'a IndexMap<String, String>>,
}

#[derive(Clone, Default)]
pub(crate) struct EmitOptions<'a> {
    /// A screen view's root: fluid width up to the frame width.
    pub fluid_root: bool,
    /// A component variant's root: only its own look; the use passes the placement in `className`.
    pub comp_root: bool,
    pub extra_attrs: &'a [String],
    /// The TEXT node a `data-text` box belongs to.
    pub text_of: Option<&'a Node>,
    pub family: Option<&'a str>,
}

pub(crate) fn elements(rn: &RNode) -> impl Iterator<Item = &RNode> {
    rn.children.iter().flatten().filter_map(|c| match c {
        Child::Node(n) => Some(n),
        Child::Text(_) => None,
    })
}

/// The plain text of a `data-text` box when it is one run (the one case a text becomes a prop or a field).
pub(crate) fn plain_text_of(rn: &RNode) -> Option<String> {
    let mut out = String::new();
    for c in rn.children.iter().flatten() {
        match c {
            Child::Text(t) => out.push_str(t),
            Child::Node(_) => return None,
        }
    }
    Some(out)
}

/// The TEXT box inside a TEXT node's `RNode`.
pub(crate) fn text_box_of(rn: &RNode) -> Option<&RNode> {
    elements(rn).find(|c| c.attrs.get("data-text") == Some("1"))
}

fn solid_hint<'t>(cn: Option<&Node>, tokens: &'t HashMap<String, String>) -> Option<&'t str> {
    let mut paints = cn?.fills.iter().flatten().filter(|p| p.visible != Some(false));
    let (p, None) = (paints.next()?, paints.next()) else { return None };
    if p.paint_type != PaintType::Solid || p.opacity.unwrap_or(1.0) != 1.0 {
        return None;
    }
    tokens.get(p.color.as_deref()?.strip_prefix('$')?).map(String::as_str)
}

/// `url("gora:media/…")` to `url("/media/…")`, noting the refs.
fn local_media(v: &str, media: &mut IndexSet<String>) -> String {
    const OPEN: &str = "url(\"gora:";
    let mut out = String::with_capacity(v.len());
    let mut rest = v;
    while let Some(at) = rest.find(OPEN) {
        let inner = &rest[at + OPEN.len()..];
        let found = inner.find('"').filter(|&end| inner[..end].strip_prefix("media/").is_some_and(|n| !n.is_empty()) && inner[end + 1..].starts_with(')'));
        match found {
            Some(end) => {
                let source = &inner[..end];
                media.insert(source.to_string());
                out.push_str(&rest[..at]);
                out.push_str("url(\"/");
                out.push_str(source);
                out.push_str("\")");
                rest = &inner[end + 2..];
            }
            None => {
                out.push_str(&rest[..at + 1]);
                rest = &rest[at + 1..];
            }
        }
    }
    out.push_str(rest);
    out
}

type Style<'r> = Vec<(&'r str, Cow<'r, str>)>;

fn style_of<'r>(rn: &'r RNode, ctx: &mut Ctx<'_>, o: &EmitOptions<'_>) -> Style<'r> {
    let mut out = Vec::new();
    for (k, v0) in rn.style.iter() {
        let mut v = Cow::Borrowed(v0);
        if k == "font-family" {
            let canvas = gora_canvas::js::trim(&v) == CANVAS_FONT;
            if canvas && o.family.is_none_or(str::is_empty) && o.text_of.is_none() {
                continue;
            }
            let family = o.family.or_else(|| o.text_of.and_then(|n| n.style.as_deref()?.font_family.as_deref()));
            if canvas && let Some(fam) = family.filter(|f| !f.is_empty() && *f != "PT Sans") {
                ctx.fonts.insert(fam.to_string());
                v = Cow::Owned(format!("'{}','PT Sans',sans-serif", fam.replace('\'', "")));
            }
            // a family the renderer wrote itself (a loaded brand font): the app has to load it too
            let named = v.strip_prefix('\'').and_then(|r| r.split_once('\'')).filter(|(name, rest)| !name.is_empty() && rest.starts_with(',')).map(|(name, _)| name);
            if let Some(named) = named.filter(|n| *n != "Geist" && *n != "PT Sans") {
                ctx.fonts.insert(named.to_string());
            }
        }
        if v.contains("gora:media/") {
            v = Cow::Owned(local_media(&v, &mut ctx.media));
        }
        out.push((k, v));
    }
    out
}

/// The route a navigation goes to, from the node's Gora link or its Figma prototype link.
fn go_of(cn: Option<&Node>, ctx: &mut Ctx<'_>) -> Option<(String, Option<String>)> {
    let cn = cn?;
    let mut key: Option<String> = cn.gora.as_deref().and_then(|g| g.go.clone()).filter(|k| !k.is_empty());
    if key.is_none() {
        let mut unlinked = false;
        for it in cn.interactions.iter().flatten() {
            if it.trigger.as_ref().and_then(|t| t.get("type")).and_then(Value::as_str) != Some("ON_CLICK") {
                continue;
            }
            for a in it.actions.iter().flatten() {
                let word = |k: &str| a.get(k).and_then(Value::as_str);
                let (Some("NODE"), Some("NAVIGATE"), Some(destination)) = (word("type"), word("navigation"), word("destinationId")) else { continue };
                if let Some(to) = ctx.board_screen.get(destination).filter(|s| !s.is_empty()) {
                    key = Some(to.clone());
                    break;
                }
                unlinked = true;
            }
            if key.is_some() {
                break;
            }
        }
        if key.is_none() && unlinked {
            ctx.warnings.push(format!("{}: a prototype link to a board that is not linked to a screen is not generated", cn.id));
        }
    }
    let key = key?;
    let route = (ctx.route_of)(&key);
    if route.as_deref().is_none_or(str::is_empty) {
        ctx.warnings.push(format!("{}: go {key} has no route", cn.id));
    }
    Some((key, route.filter(|r| !r.is_empty())))
}

fn data_text<'n>(cn: &'n Node, key: &str) -> Option<&'n str> {
    cn.gora.as_deref()?.data.as_ref()?.get(key)?.as_str()
}

fn endpoint_of(cn: Option<&Node>) -> Option<Endpoint> {
    match cn?.gora.as_deref()?.bind.as_ref()? {
        BindValue::Key(k) => parse_endpoint(k),
        BindValue::Bind(_) => None,
    }
}

struct Behavior {
    extra: Vec<String>,
    endpoint: Option<Endpoint>,
}

/// The handlers a node's Gora link, prototype link or bound request add (never inside a component body: the use adds them).
fn behavior_of(cn: Option<&Node>, ctx: &mut Ctx<'_>, env: &mut Env) -> Behavior {
    let endpoint = endpoint_of(cn);
    let named = cn.and_then(|n| data_text(n, "call")).filter(|c| is_identifier(c));
    let action = endpoint.as_ref().filter(|e| e.method != "GET").map(|e| (named.map_or_else(|| action_name_of(e), str::to_string), e));
    let route = go_of(cn, ctx).and_then(|(_, route)| route);
    let mut extra = Vec::new();
    if let Some((name, e)) = action {
        extra.push(format!("onClick={{() => actions?.{name}?.()}}"));
        env.actions.insert(name.clone(), ActionUse { name, endpoint: e.clone() });
        env.flags.actions = true;
    } else if let Some(route) = route {
        env.flags.go = true;
        extra.push(format!("onClick={{() => go?.({})}}", quote(&route)));
    }
    if !extra.is_empty() {
        extra.extend(["role=\"button\"".to_string(), "tabIndex={0}".to_string()]);
    }
    Behavior { extra, endpoint }
}

fn gid_attr(id: Option<&str>, ctx: &Ctx<'_>, scope: Scope<'_>, o: &EmitOptions<'_>) -> Option<String> {
    let id = id.filter(|_| ctx.node_ids)?;
    Some(if !scope.in_component {
        format!("data-gora-node={}", quote(id))
    } else if o.comp_root {
        "data-gora-node={gid}".to_string()
    } else {
        format!("data-gora-node={{gp({})}}", quote(id))
    })
}

fn svg_attrs(rn: &RNode, attrs: &mut Vec<String>) {
    for (k, v) in rn.attrs.iter().filter(|(k, _)| !k.starts_with("data-")) {
        let name = jsx_attr_name(k);
        attrs.push(if v.contains(['"', '\\']) { format!("{name}={{{}}}", quote(v)) } else { format!("{name}=\"{v}\"") });
    }
}

/// `^([0-9.]+)px$`
fn px_number(v: &str) -> Option<&str> {
    v.strip_suffix("px").filter(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit() || b == b'.'))
}

pub(crate) struct Emitter<'e, 'c, 'r, 'd> {
    pub ctx: &'e mut Ctx<'c>,
    pub env: &'e mut Env,
    /// `None` only while the components themselves are collected.
    pub components: Option<&'r Registry<'d>>,
    pub out: Vec<String>,
}

impl Emitter<'_, '_, '_, '_> {
    /// The lines of one element and everything under it.
    pub(crate) fn node(&mut self, rn: &RNode, scope: Scope<'_>, depth: usize, o: &EmitOptions<'_>) {
        let id = rn.attrs.get("data-id");
        let cn = id.and_then(|id| scope.by_id.get(id).copied());
        let pad = indent(depth);

        let beh = if scope.in_component { Behavior { extra: Vec::new(), endpoint: None } } else { behavior_of(cn, self.ctx, self.env) };
        let extra: Vec<String> = o.extra_attrs.iter().chain(&beh.extra).cloned().collect();
        let cursor = !beh.extra.is_empty();

        // an instance of a component: a call with props, when it is the same as the component
        if let (Some(cn), Some(id), Some(components)) = (cn, id, self.components)
            && cn.node_type == NodeType::Instance
            && !id.starts_with('I')
            && !o.fluid_root
            && !o.comp_root
            && let Some(line) = components.call(rn, cn, self.ctx, self.env, scope, depth, &extra, cursor)
        {
            return self.out.push(line);
        }

        let mut style = style_of(rn, self.ctx, o);
        let family = match cn {
            Some(n) if n.node_type == NodeType::Text => n.style.as_deref().and_then(|s| s.font_family.as_deref()),
            _ => o.family,
        };

        // the root of a screen view is fluid up to the frame's width; the root of a component variant carries no placement
        let mut root_classes = String::new();
        if o.fluid_root {
            for (prop, before, after) in [("width", "w-full max-w-[", "px] mx-auto "), ("height", "min-h-[", "px] ")] {
                if let Some(at) = style.iter().position(|(k, _)| *k == prop)
                    && let Some(n) = px_number(&style[at].1)
                {
                    root_classes.push_str(&format!("{before}{n}{after}"));
                    style.remove(at);
                }
            }
        }
        let text_box = rn.attrs.get("data-text") == Some("1");
        let hints = TokenHints { bg: solid_hint(cn, self.ctx.tokens), text: if text_box { solid_hint(o.text_of, self.ctx.tokens) } else { None } };
        let classes = classes_of(style.iter().map(|(k, v)| (*k, v.as_ref())), hints, |p| o.comp_root && PLACEMENT_PROPS.contains(&p));
        let mut cls = gora_canvas::js::trim(&format!("{root_classes}{classes}")).to_string();
        if cursor {
            cls = gora_canvas::js::trim(&format!("{cls} cursor-pointer")).to_string();
        }

        // a list: the first child is the row, the others are the samples of it
        let list = beh.endpoint.as_ref().filter(|e| e.method == "GET").zip(cn).and_then(|(e, cn)| data_text(cn, "list").map(|l| (e, cn, l)));
        let gid = gid_attr(id, self.ctx, scope, o);
        let tag = rn.tag.as_str();
        let mut attrs: Vec<String> = Vec::new();
        if matches!(rn.tag, Tag::Svg | Tag::G | Tag::Path | Tag::Defs | Tag::LinearGradient | Tag::RadialGradient | Tag::Stop) {
            svg_attrs(rn, &mut attrs);
        }
        if rn.tag == Tag::Img {
            svg_attrs(rn, &mut attrs);
            attrs.push("alt=\"\"".into());
        }
        if o.comp_root {
            attrs.push(format!("className={{cx({}, className)}}", quote(&cls)));
            attrs.push("onClick={onClick}".into());
            attrs.push("{...(onClick ? { role: \"button\", tabIndex: 0 } : {})}".into());
        } else if !cls.is_empty() {
            attrs.push(class_attr(&cls));
        }
        attrs.extend(gid);
        attrs.extend(extra);
        let open = if attrs.is_empty() { tag.to_string() } else { format!("{tag} {}", attrs.join(" ")) };

        if let Some(html) = rn.html {
            return self.out.push(format!("{pad}<{open} dangerouslySetInnerHTML={{{{ __html: {} }}}} />", quote(html)));
        }
        if let Some((endpoint, cn, list_id)) = list {
            self.out.push(format!("{pad}<{open}>"));
            self.list(rn, cn, list_id, endpoint, scope, depth);
            return self.out.push(format!("{pad}</{tag}>"));
        }

        // the text box of a TEXT node: a prop, a field, or the literal
        if text_box {
            let text_id = o.text_of.map(|n| n.id.as_str());
            let slot = text_id.and_then(|t| scope.slots?.get(t).copied()).filter(|s| !s.is_empty());
            let field = text_id.and_then(|t| scope.row?.get(t)).filter(|f| !f.is_empty()).cloned();
            let object = match o.text_of {
                Some(text_of) if !scope.in_component && scope.row.is_none() => self.object_read(text_of, plain_text_of(rn)),
                _ => None,
            };
            if let Some(slot) = slot {
                return self.out.push(format!("{pad}<{open}>{{{slot}}}</{tag}>"));
            }
            if let Some(field) = field {
                self.env.flags.data = true;
                return self.out.push(format!("{pad}<{open}>{{row.{field}}}</{tag}>"));
            }
            if let Some(object) = object {
                self.env.flags.data = true;
                return self.out.push(format!("{pad}<{open}>{{{object}}}</{tag}>"));
            }
        }

        let kids = rn.children.as_deref().unwrap_or(&[]);
        if kids.is_empty() {
            return self.out.push(format!("{pad}<{open} />"));
        }
        if kids.iter().all(|k| matches!(k, Child::Text(_))) {
            let text: String = kids.iter().filter_map(|k| if let Child::Text(t) = k { Some(jsx_text(t)) } else { None }).collect();
            return self.out.push(format!("{pad}<{open}>{text}</{tag}>"));
        }
        self.out.push(format!("{pad}<{open}>"));
        // what a child needs from its parent: the TEXT node of a text box, the font family of the runs
        let child = EmitOptions { text_of: cn.filter(|n| n.node_type == NodeType::Text).or(o.text_of), family, ..EmitOptions::default() };
        for k in kids {
            match k {
                Child::Text(t) => self.out.push(format!("{}{}", indent(depth + 1), jsx_text(t))),
                Child::Node(n) => self.node(n, scope, depth + 1, &child),
            }
        }
        self.out.push(format!("{pad}</{tag}>"));
    }

    /// `data?.profile?.name` for a text bound to one field of a single object.
    fn object_read(&mut self, cn: &Node, text: Option<String>) -> Option<String> {
        let endpoint = endpoint_of(Some(cn)).filter(|e| e.method == "GET")?;
        let read = data_text(cn, "read").filter(|r| is_dotted_identifier(r))?;
        let raw = data_text(cn, "id");
        let id = match raw {
            Some(r) if is_identifier(r) => r.to_string(),
            other => {
                if let Some(r) = other {
                    self.ctx.warnings.push(format!("gora.data.id {} on {} is not an identifier: using the resource name", quote(r), cn.id));
                }
                resource_of(&endpoint)
            }
        };
        let first = read.split('.').next().unwrap_or(read);
        let usage = self.env.data.entry(id.clone()).or_insert_with(|| DataUse { id: id.clone(), endpoint, kind: DataKind::Object, fields: IndexSet::new() });
        usage.fields.insert(first.to_string());
        // a list with the same id keeps its rows: the field has nowhere to go there (nor has `__proto__` in JavaScript)
        let sample = self.env.samples.entry(id.clone()).or_insert_with(|| Sample::Object(Row::new()));
        if let Sample::Object(row) = sample
            && first != "__proto__"
        {
            row.insert(first.to_string(), text.unwrap_or_default());
        }
        Some(format!("data?.{id}?.{}", read.split('.').collect::<Vec<_>>().join("?.")))
    }

    fn list(&mut self, rn: &RNode, cn: &Node, list_id: &str, endpoint: &Endpoint, scope: Scope<'_>, depth: usize) {
        if !is_identifier(list_id) {
            return self.ctx.warnings.push(format!("{}: the list id {} is not a name", cn.id, quote(list_id)));
        }
        let kids: Vec<&RNode> = elements(rn).collect();
        let Some(&template) = kids.first() else { return self.ctx.warnings.push(format!("{}: a list without a row template", cn.id)) };
        let mut fields = IndexMap::new();
        collect_fields(template, scope, &mut fields);
        let rows: Vec<Row> = kids
            .iter()
            .map(|sibling| {
                let mut row = Row::new();
                sample_of(template, sibling, &fields, &mut row);
                row
            })
            .collect();
        let usage = self.env.data.entry(list_id.to_string()).or_insert_with(|| DataUse { id: list_id.to_string(), endpoint: endpoint.clone(), kind: DataKind::List, fields: IndexSet::new() });
        usage.fields.extend(fields.values().cloned());
        self.env.samples.insert(list_id.to_string(), Sample::Rows(rows));
        self.env.flags.data = true;
        let pad = indent(depth + 1);
        self.out.push(format!("{pad}{{(data?.{list_id} ?? []).map((row, i) => ("));
        let key = ["key={i}".to_string()];
        self.node(template, Scope { row: Some(&fields), ..scope }, depth + 3, &EmitOptions { extra_attrs: &key, ..EmitOptions::default() });
        self.out.push(format!("{pad}))}}"));
    }
}

/// Fields of a row template: the nodes of the template that name a field.
fn collect_fields(rn: &RNode, scope: Scope<'_>, out: &mut IndexMap<String, String>) {
    if let Some(cn) = rn.attrs.get("data-id").and_then(|id| scope.by_id.get(id))
        && cn.node_type == NodeType::Text
        && let Some(read) = data_text(cn, "read").filter(|r| is_identifier(r))
    {
        out.insert(cn.id.clone(), read.to_string());
    }
    for k in elements(rn) {
        collect_fields(k, scope, out);
    }
}

/// Text of the node at the same place of a sibling row.
fn sample_of(template: &RNode, sibling: &RNode, fields: &IndexMap<String, String>, row: &mut Row) {
    if let Some(field) = template.attrs.get("data-id").and_then(|id| fields.get(id))
        && field != "__proto__"
    {
        row.insert(field.clone(), text_box_of(sibling).and_then(plain_text_of).unwrap_or_default());
    }
    for (a, b) in elements(template).zip(elements(sibling)) {
        sample_of(a, b, fields, row);
    }
}
