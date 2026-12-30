//! Every `COMPONENT_SET` (or lone `COMPONENT`) of the document becomes a React component whose variant properties are typed
//! literal-union props and whose text layers are string props. An instance becomes a call of it only when it is the component plus its
//! own text and placement: one with other overrides is written inline (and said so), never approximated.
use crate::CodegenError;
use crate::css_tw::{PLACEMENT_PROPS, TokenHints, classes_of};
use crate::emit::{Ctx, EmitOptions, Emitter, Env, Scope, check_nesting, elements, plain_text_of, text_box_of};
use crate::jsx::{camel, class_attr, indent, jsx_attr, pascal, quote};
use gora_canvas::js;
use gora_canvas::render::{Child, DocRef, RNode, RenderOptions, Resolved, flatten_resolved, render_node_root};
use gora_canvas::{Node, NodeType};
use indexmap::{IndexMap, IndexSet};
use std::collections::{HashMap, HashSet};

struct Slot {
    id: String,
    prop: String,
}

struct Variant<'d> {
    id: &'d str,
    /// In the order JavaScript lists the keys.
    props: IndexMap<String, String>,
    tree: RNode,
    resolved: Resolved<'d>,
    signature: String,
    /// Every text layer that is one plain run.
    slots: Vec<Slot>,
}

struct PropDef {
    key: String,
    prop: String,
    values: Vec<String>,
}

struct CompDef<'d> {
    name: String,
    prop_defs: Vec<PropDef>,
    /// Prop name and default text.
    text_props: Vec<(String, String)>,
    variants: Vec<Variant<'d>>,
}

/// `url(#x)` to `url(#)` and `id="x"` to nothing.
fn normalized(s: &str) -> String {
    let cut = |s: &str, open: &str, close: char, keep: &str| {
        let mut out = String::with_capacity(s.len());
        let mut rest = s;
        while let Some(at) = rest.find(open) {
            let Some(end) = rest[at + open.len()..].find(close) else { break };
            out.push_str(&rest[..at]);
            out.push_str(keep);
            rest = &rest[at + open.len() + end + close.len_utf8()..];
        }
        out.push_str(rest);
        out
    };
    if !s.contains("id=\"") && !s.contains("url(#") {
        return s.to_string();
    }
    cut(&cut(s, "id=\"", '"', ""), "url(#", ')', "url(#)")
}

/// A structure and style signature of a tree: placement of the root and plain text runs do not count.
fn signature(rn: &RNode, root: bool, out: &mut String) {
    let pairs = |out: &mut String, list: &mut dyn Iterator<Item = (&str, &str)>| {
        out.push('{');
        for (i, (k, v)) in list.enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str(&quote(k));
            out.push(':');
            out.push_str(&quote(&normalized(v)));
        }
        out.push('}');
    };
    out.push('[');
    out.push_str(&quote(rn.tag.as_str()));
    out.push(',');
    pairs(out, &mut rn.attrs.iter().filter(|(k, _)| !k.starts_with("data-") || *k == "data-text"));
    out.push(',');
    pairs(out, &mut rn.style.iter().filter(|(k, _)| !(root && PLACEMENT_PROPS.contains(k))));
    out.push_str(",[");
    if rn.attrs.get("data-text") == Some("1") && plain_text_of(rn).is_some() {
        out.push_str("\"#\"");
    } else {
        for (i, c) in rn.children.iter().flatten().enumerate() {
            if i > 0 {
                out.push(',');
            }
            match c {
                Child::Text(_) => out.push_str("\"t\""),
                Child::Node(n) => signature(n, false, out),
            }
        }
    }
    out.push_str("],");
    match rn.html {
        Some(html) => out.push_str(&quote(&normalized(html))),
        None => out.push_str("null"),
    }
    out.push(']');
}

fn signature_of(rn: &RNode) -> String {
    let mut out = String::new();
    signature(rn, true, &mut out);
    out
}

/// The plain text runs of a tree in drawing order: the TEXT node id and its text.
fn text_runs<'t>(rn: &'t RNode, out: &mut Vec<(Option<&'t str>, String)>) {
    if rn.attrs.get("data-t") == Some("TEXT") {
        if let Some(text) = text_box_of(rn).and_then(plain_text_of) {
            out.push((rn.attrs.get("data-id"), text));
        }
        return;
    }
    for k in elements(rn) {
        text_runs(k, out);
    }
}

fn array_index(key: &str) -> Option<u32> {
    let canonical = !key.is_empty() && (key.len() == 1 || !key.starts_with('0')) && key.bytes().all(|b| b.is_ascii_digit());
    canonical.then(|| key.parse().ok().filter(|n| *n != u32::MAX)).flatten()
}

/// The order of `Object.keys`: array indices first.
fn js_order(mut map: IndexMap<String, String>) -> IndexMap<String, String> {
    if map.keys().any(|k| array_index(k).is_some()) {
        map.sort_by(|a, _, b, _| array_index(a).map_or(u64::MAX, u64::from).cmp(&array_index(b).map_or(u64::MAX, u64::from)));
    }
    map
}

/// `^\s*([^=]+?)\s*=\s*(.+?)\s*$` for one part of a variant name.
fn assignment(part: &str) -> Option<(&str, &str)> {
    let line_end = |c: char| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}');
    let (left, right) = part.split_once('=')?;
    // all blank: the lazy group is left with the last character it may take
    let key = match js::trim(left) {
        "" => &left[left.char_indices().next_back()?.0..],
        k => k,
    };
    let value = match js::trim(right) {
        "" => {
            let (at, c) = right.char_indices().rev().find(|(_, c)| !line_end(*c))?;
            &right[at..at + c.len_utf8()]
        }
        v if v.contains(line_end) => return None,
        v => v,
    };
    Some((key, value))
}

fn variant_props_of(n: &Node) -> IndexMap<String, String> {
    if let Some(props) = n.variant_properties.as_ref().filter(|p| !p.is_empty()) {
        return js_order(props.clone());
    }
    let mut out = IndexMap::new();
    for (k, v) in n.name.split(',').filter_map(assignment) {
        if k != "__proto__" {
            out.insert(k.to_string(), v.to_string());
        }
    }
    js_order(out)
}

pub(crate) struct Registry<'d> {
    defs: Vec<CompDef<'d>>,
    by_variant: HashMap<&'d str, (usize, usize)>,
}

impl<'d> Registry<'d> {
    /// `options` carry the media, the fonts and the library of `doc`.
    pub(crate) fn new(doc: DocRef<'d>, options: &RenderOptions<'d>, warnings: &mut Vec<String>) -> Result<Self, CodegenError> {
        let mut by_id: HashMap<&str, &Node> = HashMap::new();
        let all: Vec<&'d Node> = doc.boards.iter().flat_map(|b| &b.nodes).collect();
        let mut children: HashMap<&str, Vec<&'d Node>> = HashMap::new();
        for &n in &all {
            by_id.entry(&n.id).or_insert(n);
            if n.node_type == NodeType::Component
                && let Some(p) = n.p.as_deref()
            {
                children.entry(p).or_default().push(n);
            }
        }
        let sets = all.iter().filter(|n| n.node_type == NodeType::ComponentSet);
        let lone = all.iter().filter(|n| n.node_type == NodeType::Component && !n.p.as_deref().is_some_and(|p| by_id.get(p).is_some_and(|parent| parent.node_type == NodeType::ComponentSet)));
        let groups = sets.map(|&s| (s, children.get(s.id.as_str()).cloned().unwrap_or_default())).chain(lone.map(|&c| (c, vec![c])));

        let mut registry = Registry { defs: Vec::new(), by_variant: HashMap::new() };
        let mut taken: HashSet<String> = HashSet::new();
        let mut next_number: HashMap<String, usize> = HashMap::new();
        for (root, parts) in groups {
            if parts.is_empty() {
                continue;
            }
            let base = pascal(&root.name, "Component");
            let mut name = base.clone();
            // continues where the last same name stopped: thousands of "Button" stay linear
            let i = next_number.entry(base.clone()).or_insert(2);
            while taken.contains(&name) {
                name = format!("{base}{i}");
                *i += 1;
            }
            taken.insert(name.clone());
            if let Some(def) = build(doc, options, root, &parts, name, warnings)? {
                let at = registry.defs.len();
                for (v, variant) in def.variants.iter().enumerate() {
                    registry.by_variant.insert(variant.id, (at, v));
                }
                registry.defs.push(def);
            }
        }
        Ok(registry)
    }

    /// The `<Name ... />` line of an instance node, or `None` when the instance cannot be one.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn call(&self, rn: &RNode, cn: &Node, ctx: &mut Ctx<'_>, env: &mut Env, scope: Scope<'_>, depth: usize, extra: &[String], cursor: bool) -> Option<String> {
        let &(def, variant) = self.by_variant.get(cn.component_id.as_deref().unwrap_or(""))?;
        let def = self.defs.get(def)?;
        let variant = def.variants.get(variant)?;
        if signature_of(rn) != variant.signature {
            ctx.warnings.push(format!("instance {} of {} differs from the component beyond its text: written inline", cn.id, def.name));
            return None;
        }
        let mut runs = Vec::new();
        text_runs(rn, &mut runs);
        if runs.len() != variant.slots.len() {
            return None;
        }
        let mut attrs: Vec<String> = def.prop_defs.iter().filter_map(|p| variant.props.get(&p.key).map(|v| jsx_attr(&p.prop, v))).collect();
        let defaults: HashMap<&str, &str> = def.text_props.iter().map(|(p, d)| (p.as_str(), d.as_str())).collect();
        for (slot, (_, text)) in variant.slots.iter().zip(&runs) {
            if defaults.get(slot.prop.as_str()) != Some(&text.as_str()) {
                attrs.push(jsx_attr(&slot.prop, text));
            }
        }
        let placement = classes_of(rn.style.iter().filter(|(k, _)| PLACEMENT_PROPS.contains(k)), TokenHints::default(), |_| false);
        let cls = format!("{placement}{}", if cursor { " cursor-pointer" } else { "" });
        let cls = js::trim(&cls);
        if !cls.is_empty() {
            attrs.push(class_attr(cls));
        }
        if let Some(id) = rn.attrs.get("data-id").filter(|_| ctx.node_ids) {
            attrs.push(if scope.in_component { format!("gid={{gp({})}}", quote(id)) } else { jsx_attr("gid", id) });
        }
        attrs.extend(extra.iter().filter(|e| !e.starts_with("role=") && !e.starts_with("tabIndex")).cloned());
        env.uses.insert(def.name.clone());
        let space = if attrs.is_empty() { "" } else { " " };
        Some(format!("{}<{}{space}{} />", indent(depth), def.name, attrs.join(" ")))
    }

    fn file_of(&self, def: &CompDef<'d>, ctx: &mut Ctx<'_>) -> String {
        let mut env = Env::default();
        let bodies: Vec<Vec<String>> = def
            .variants
            .iter()
            .map(|v| {
                let by_id: HashMap<&str, &Node> = flatten_resolved(&v.resolved).into_iter().map(|f| (f.node.id.as_str(), f.node)).collect();
                let slots: HashMap<&str, &str> = v.slots.iter().map(|s| (s.id.as_str(), s.prop.as_str())).collect();
                let scope = Scope { by_id: &by_id, in_component: true, slots: Some(&slots), row: None };
                let mut emitter = Emitter { ctx: &mut *ctx, env: &mut env, components: Some(self), out: Vec::new() };
                emitter.node(&v.tree, scope, if def.variants.len() > 1 { 3 } else { 2 }, &EmitOptions { comp_root: true, ..EmitOptions::default() });
                emitter.out
            })
            .collect();
        let name = &def.name;
        let mut lines: Vec<String> = vec![format!("// @gora-generated: component {name} of the design (regenerate, do not edit)"), "import { cx } from \"@/lib/cx\"".into()];
        lines.extend(env.uses.iter().filter(|u| *u != name).map(|u| format!("import {{ {u} }} from \"./{u}\"")));
        lines.push(String::new());
        lines.push(format!("export interface {name}Props {{"));
        lines.extend(def.prop_defs.iter().map(|p| format!("  {}?: {}", p.prop, p.values.iter().map(|v| quote(v)).collect::<Vec<_>>().join(" | "))));
        lines.extend(def.text_props.iter().map(|(p, _)| format!("  {p}?: string")));
        lines.extend(["  className?: string".into(), "  onClick?: () => void".into()]);
        if ctx.node_ids {
            lines.push("  gid?: string".into());
        }
        lines.extend(["}".into(), String::new()]);
        let mut destructure: Vec<String> = def.prop_defs.iter().map(|p| format!("{} = {}", p.prop, quote(p.values.first().map_or("", String::as_str)))).collect();
        destructure.extend(def.text_props.iter().map(|(p, d)| format!("{p} = {}", quote(d))));
        destructure.extend(["className".into(), "onClick".into()]);
        if ctx.node_ids {
            destructure.push("gid".into());
        }
        lines.push(format!("export function {name}({{ {} }}: {name}Props) {{", destructure.join(", ")));
        if ctx.node_ids {
            lines.push("  const pre = gid === undefined ? \"\" : gid.startsWith(\"I\") ? gid : `I${gid}`".into());
            lines.push("  const gp = (local: string) => `${pre};${local}`".into());
        }
        if def.variants.len() == 1 {
            lines.push("  return (".into());
            lines.extend(bodies.into_iter().flatten());
            lines.push("  )".into());
        } else {
            lines.push(format!("  const variant = [{}].join(\"|\")", def.prop_defs.iter().map(|p| p.prop.as_str()).collect::<Vec<_>>().join(", ")));
            lines.push("  switch (variant) {".into());
            for (i, (v, body)) in def.variants.iter().zip(bodies).enumerate() {
                let key = def.prop_defs.iter().map(|p| v.props.get(&p.key).map_or("", String::as_str)).collect::<Vec<_>>().join("|");
                lines.push(if i == 0 { "    default:".into() } else { format!("    case {}:", quote(&key)) });
                lines.push("      return (".into());
                lines.extend(body.into_iter().map(|l| format!("  {l}")));
                lines.push("      )".into());
            }
            lines.push("  }".into());
        }
        lines.extend(["}".into(), String::new()]);
        lines.join("\n")
    }

    /// Name and text of every component file.
    pub(crate) fn files(&self, ctx: &mut Ctx<'_>) -> Vec<(String, String)> {
        self.defs.iter().map(|d| (format!("src/components/{}.tsx", d.name), self.file_of(d, ctx))).collect()
    }
}

/// The first of `base`, `base2`, `base3` ... that `used` does not hold; `next` remembers where each base stopped.
fn unused(base: &str, used: impl Fn(&str) -> bool, next: &mut HashMap<String, usize>) -> String {
    let mut name = base.to_string();
    if used(&name) {
        let n = next.entry(base.to_string()).or_insert(2);
        while used(&name) {
            name = format!("{base}{n}");
            *n += 1;
        }
    }
    name
}

fn build<'d>(doc: DocRef<'d>, options: &RenderOptions<'d>, root: &Node, parts: &[&'d Node], name: String, warnings: &mut Vec<String>) -> Result<Option<CompDef<'d>>, CodegenError> {
    let mut variants = Vec::new();
    let mut names = Vec::new();
    for part in parts {
        let Some((tree, resolved)) = render_node_root(doc, &part.id, options)? else { continue };
        check_nesting(&tree)?;
        let signature = signature_of(&tree);
        variants.push(Variant { id: &part.id, props: variant_props_of(part), tree, resolved, signature, slots: Vec::new() });
        names.push(part.name.as_str());
    }
    if variants.is_empty() {
        warnings.push(format!("component {}: nothing to draw", root.name));
        return Ok(None);
    }
    let mut keys: IndexSet<String> = variants.iter().flat_map(|v| v.props.keys().cloned()).collect();
    let by_name = keys.is_empty();
    if by_name && variants.len() > 1 {
        keys.insert("variant".into());
    }
    let mut used: HashSet<String> = ["className", "onClick", "gid", "children"].iter().map(|s| s.to_string()).collect();
    let prop_defs: Vec<PropDef> = keys
        .into_iter()
        .map(|key| {
            let prop = unused(&camel(&key, "variant"), |n| used.contains(n), &mut HashMap::new());
            used.insert(prop.clone());
            let values: IndexSet<String> = variants
                .iter()
                .zip(&names)
                .map(|(v, name)| if by_name { (*name).to_string() } else { v.props.get(&key).cloned().unwrap_or_default() })
                .collect();
            PropDef { key, prop, values: values.into_iter().collect() }
        })
        .collect();
    if by_name && variants.len() > 1 {
        for (v, name) in variants.iter_mut().zip(&names) {
            v.props = IndexMap::from([("variant".to_string(), (*name).to_string())]);
        }
    }
    // text props, named by the layer
    let mut text_props: IndexMap<String, String> = IndexMap::new();
    for v in &mut variants {
        let layers: HashMap<&str, &str> = flatten_resolved(&v.resolved).into_iter().map(|f| (f.node.id.as_str(), f.node.name.as_str())).collect();
        let mut runs = Vec::new();
        text_runs(&v.tree, &mut runs);
        let mut seen: HashSet<String> = HashSet::new();
        let mut next = HashMap::new();
        let mut slots = Vec::with_capacity(runs.len());
        for (id, text) in runs {
            let layer = layers.get(id.unwrap_or("")).copied().unwrap_or("text");
            let mut prop = unused(&camel(layer, "text"), |n| seen.contains(n), &mut next);
            seen.insert(prop.clone());
            if !text_props.contains_key(&prop) && used.contains(&prop) {
                prop.push_str("Text");
            }
            if !text_props.contains_key(&prop) {
                text_props.insert(prop.clone(), text.clone());
                used.insert(prop.clone());
            }
            slots.push(Slot { id: id.unwrap_or("").to_string(), prop });
        }
        v.slots = slots;
    }
    Ok(Some(CompDef { name, prop_defs, text_props: text_props.into_iter().collect(), variants }))
}
