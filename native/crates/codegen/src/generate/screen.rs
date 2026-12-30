//! One screen: the view of its frames, the fixtures and the container.
use super::{CodegenOptions, FileKind, GENERATOR_VERSION, GeneratedFile, GeneratedScreen, GeneratedView, Owner, ScreenBoards, Target, default_route, dev_of, dev_rank, frame_hash, sha256_hex, split_screen_key};
use crate::CodegenError;
use crate::bindings::{ActionUse, DataKind, DataUse, hook_name_of, resource_of, row_type_of};
use crate::components::Registry;
use crate::emit::{Ctx, EmitOptions, Emitter, Env, Flags, Scope, check_nesting};
use crate::jsx::{camel, kebab, pascal};
use gora_canvas::render::{RenderOptions, flatten_resolved, render_board, resolve_board};
use gora_canvas::{Node, js, locale_compare};
use indexmap::IndexMap;
use std::collections::{HashMap, HashSet};

pub(super) struct Made {
    pub screen: GeneratedScreen,
    pub files: Vec<GeneratedFile>,
    /// What the screen reads and calls, for the data layer.
    pub env: Env,
}

struct Body {
    export_name: String,
    rank: u8,
    lines: Vec<String>,
    flags: Flags,
}

fn stamp(hash: &str) -> String {
    format!("// @gora-generated frame={hash} generator={GENERATOR_VERSION}: never edit this file by hand; change the frame and generate again")
}

fn data_type(reads: &[&DataUse]) -> Option<String> {
    let fields: Vec<String> = reads
        .iter()
        .map(|r| {
            let ty = if r.fields.is_empty() {
                "unknown".to_string()
            } else {
                format!("{}{}", row_type_of(&resource_of(&r.endpoint)), if r.kind == DataKind::List { "[]" } else { "" })
            };
            format!("{}?: {ty}", r.id)
        })
        .collect();
    (!fields.is_empty()).then(|| format!("{{ {} }}", fields.join("; ")))
}

pub(super) fn screen(
    screen: &ScreenBoards<'_>,
    ctx: &mut Ctx<'_>,
    registry: &Registry<'_>,
    render: &RenderOptions<'_>,
    options: &CodegenOptions<'_>,
) -> Result<Made, CodegenError> {
    let (app, slug) = split_screen_key(&screen.key);
    let base = pascal(slug, "Screen");
    let dir = format!("src/screens/{app}/{}", slug.split('.').map(kebab).collect::<Vec<_>>().join("-"));
    let mut env = Env::default();
    let mut views: Vec<GeneratedView> = Vec::new();
    let mut bodies: Vec<Body> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for &board in &screen.boards {
        let dev = dev_of(board);
        let rank_name = if dev.starts_with('m') {
            "Mobile"
        } else if dev.starts_with('t') {
            "Tablet"
        } else {
            "Web"
        };
        if !seen.insert(rank_name) {
            ctx.warnings.push(format!("{}: a second {rank_name} frame ({}) is not generated: one frame per size", screen.key, board.header.name));
            continue;
        }
        let tree = render_board(board, render)?;
        check_nesting(&tree)?;
        let resolved = resolve_board(board, render)?;
        let by_id: HashMap<&str, &Node> = flatten_resolved(&resolved).into_iter().map(|f| (f.node.id.as_str(), f.node)).collect();
        env.flags = Flags::default();
        let mut emitter = Emitter { ctx: &mut *ctx, env: &mut env, components: Some(registry), out: Vec::new() };
        emitter.node(&tree, Scope { by_id: &by_id, in_component: false, slots: None, row: None }, 2, &EmitOptions { fluid_root: true, ..EmitOptions::default() });
        let lines = emitter.out;
        let root = board.nodes.first();
        let size = |v: Option<f64>| js::round(v.unwrap_or(0.0));
        let export_name = format!("{base}{rank_name}View");
        bodies.push(Body { export_name: export_name.clone(), rank: dev_rank(&dev), lines, flags: env.flags });
        views.push(GeneratedView { board: board.header.id.clone(), dev, export_name, width: size(root.and_then(|n| n.w)), height: size(root.and_then(|n| n.h)), hash: frame_hash(board) });
    }
    if options.merge_responsive {
        ctx.warnings.push(format!("{}: merging the frames into one responsive view is not implemented; one view per frame is written", screen.key));
    }

    // the data and actions this screen uses
    let reads: Vec<&DataUse> = env.data.values().collect();
    let actions: Vec<&ActionUse> = env.actions.values().collect();
    let go = bodies.iter().any(|b| b.flags.go);
    let props = format!("{base}ViewProps");
    let mut imports: IndexMap<String, Vec<String>> = IndexMap::new();
    for r in reads.iter().filter(|r| !r.fields.is_empty()) {
        let resource = resource_of(&r.endpoint);
        let row = row_type_of(&resource);
        let types = imports.entry(resource).or_default();
        if !types.contains(&row) {
            types.push(row);
        }
    }
    imports.sort_by(|a, _, b, _| js::cmp_utf16(a, b));
    let joined_hash = views.iter().map(|v| v.hash.as_str()).collect::<Vec<_>>().join("+");
    let mut out: Vec<String> = vec![stamp(&joined_hash), String::new()];
    out.extend(imports.iter().map(|(res, types)| format!("import type {{ {} }} from \"@/api/{res}\"", types.join(", "))));
    out.extend(env.uses.iter().map(|u| format!("import {{ {u} }} from \"@/components/{u}\"")));
    let data = data_type(&reads);
    out.extend([String::new(), format!("export interface {props} {{")]);
    out.extend(data.iter().map(|d| format!("  data?: {d}")));
    if !actions.is_empty() {
        out.push(format!("  actions?: {{ {} }}", actions.iter().map(|a| format!("{}?: () => void", a.name)).collect::<Vec<_>>().join("; ")));
    }
    if go {
        out.push("  go?: (to: string) => void".into());
    }
    out.extend(["}".into(), String::new()]);
    let names: Vec<(String, u8)> = bodies.iter().map(|b| (b.export_name.clone(), b.rank)).collect();
    for b in bodies {
        let used: Vec<&str> = [(b.flags.data, "data"), (b.flags.actions, "actions"), (b.flags.go, "go")].iter().filter(|(on, _)| *on).map(|(_, n)| *n).collect();
        let arg = if used.is_empty() { "_props".to_string() } else { format!("{{ {} }}", used.join(", ")) };
        out.push(format!("export function {}({arg}: {props}) {{", b.export_name));
        out.push("  return (".into());
        out.extend(b.lines);
        out.extend(["  )".into(), "}".into(), String::new()]);
    }
    let combined = format!("{base}View");
    if let [(only, _)] = names.as_slice() {
        out.extend([format!("export const {combined} = {only}"), String::new()]);
    } else {
        out.extend([format!("export function {combined}(props: {props}) {{"), "  return (".into(), "    <>".into()]);
        let from = |rank: u8| if rank == 1 { 481 } else { 901 };
        for (i, (name, rank)) in names.iter().enumerate() {
            let mut classes = Vec::new();
            if i > 0 {
                classes.push("hidden".to_string());
                classes.push(format!("min-[{}px]:block", from(*rank)));
            }
            if let Some((_, next)) = names.get(i + 1) {
                classes.push(format!("min-[{}px]:hidden", from(*next)));
            }
            let cls = if classes.is_empty() { String::new() } else { format!(" className=\"{}\"", classes.join(" ")) };
            out.push(format!("      <div{cls}><{name} {{...props}} /></div>"));
        }
        out.extend(["    </>".into(), "  )".into(), "}".into(), String::new()]);
    }
    let mut view = out.join("\n");
    view.truncate(view.trim_end_matches(js::is_space).len());
    view.push('\n');

    // fixtures: what the frames show
    let fixtures = match &data {
        Some(_) => {
            let mut lines = vec![stamp(&joined_hash), format!("import type {{ {props} }} from \"./Screen.view\""), String::new(), format!("export const sample: NonNullable<{props}[\"data\"]> = {{")];
            lines.extend(reads.iter().map(|r| {
                let sample = match env.samples.get(&r.id) {
                    Some(s) => gora_canvas::json::stringify(&s.to_value()),
                    None => if r.kind == DataKind::List { "[]" } else { "{}" }.to_string(),
                };
                format!("  {}: {sample},", r.id)
            }));
            lines.extend(["}".into(), String::new()]);
            lines.join("\n")
        }
        None => format!("{}\nexport const sample = undefined\n", stamp("none")),
    };

    let view_path = format!("{dir}/Screen.view.tsx");
    let fixtures_path = format!("{dir}/Screen.fixtures.ts");
    let container_path = format!("{dir}/Screen.tsx");
    let key = Some(screen.key.clone());
    let container = container(options.target, &base, &combined, &reads, &actions, go);
    let files = vec![
        GeneratedFile { screen: key.clone(), ..GeneratedFile::generated(view_path.clone(), view, FileKind::View) },
        GeneratedFile { screen: key.clone(), ..GeneratedFile::generated(fixtures_path.clone(), fixtures, FileKind::Fixtures) },
        GeneratedFile { screen: key, owner: Owner::Agent, ..GeneratedFile::generated(container_path.clone(), container, FileKind::Container) },
    ];
    let bindings = reads
        .iter()
        .map(|r| format!("read {} -> data.{}", r.endpoint.reference, r.id))
        .chain(actions.iter().map(|a| format!("call {} -> actions.{}", a.endpoint.reference, a.name)))
        .collect();
    let route = match options.route_of {
        Some(f) => f(&screen.key).unwrap_or_else(|| default_route(&screen.key)),
        None => default_route(&screen.key),
    };
    let mut hash = sha256_hex(&joined_hash);
    hash.truncate(16);
    let made = GeneratedScreen { key: screen.key.clone(), base, dir, route, views, view_path, container_path, fixtures_path, bindings, hash };
    Ok(Made { screen: made, files, env })
}

/// The container of a screen: hooks, navigation, and the view. Written once.
fn container(target: Target, base: &str, combined: &str, reads: &[&DataUse], actions: &[&ActionUse], go: bool) -> String {
    let next = target == Target::Next;
    let mut hooks: IndexMap<String, Vec<String>> = IndexMap::new();
    let endpoints = reads.iter().map(|r| &r.endpoint).chain(actions.iter().map(|a| &a.endpoint));
    for e in endpoints {
        let names = hooks.entry(resource_of(e)).or_default();
        let name = hook_name_of(e);
        if !names.contains(&name) {
            names.push(name);
        }
    }
    hooks.sort_by(|a, _, b, _| locale_compare(a, b));
    let mut lines: Vec<String> = vec![
        if next { "\"use client\"".into() } else { String::new() },
        match (go, next) {
            (false, _) => String::new(),
            (true, true) => "import { useRouter } from \"next/navigation\"".into(),
            (true, false) => "import { useNavigate } from \"react-router-dom\"".into(),
        },
    ];
    for (resource, mut names) in hooks {
        names.sort_by(|a, b| js::cmp_utf16(a, b));
        lines.push(format!("import {{ {} }} from \"@/api/{resource}\"", names.join(", ")));
    }
    lines.extend([
        format!("import {{ {combined} }} from \"./Screen.view\""),
        String::new(),
        "// This container is yours: the markup is generated in Screen.view.tsx (never edit it); data, state and navigation live here.".into(),
        format!("export default function {base}Screen() {{"),
    ]);
    if go {
        lines.push(if next { "  const router = useRouter()".into() } else { "  const navigate = useNavigate()".into() });
    }
    lines.extend(reads.iter().map(|r| format!("  const {} = {}()", camel(&r.id, "value"), hook_name_of(&r.endpoint))));
    lines.extend(actions.iter().map(|a| format!("  const {} = {}()", a.name, hook_name_of(&a.endpoint))));
    let mut props = Vec::new();
    if !reads.is_empty() {
        props.push(format!("data={{{{ {} }}}}", reads.iter().map(|r| format!("{}: {}.data", r.id, camel(&r.id, "value"))).collect::<Vec<_>>().join(", ")));
    }
    if !actions.is_empty() {
        props.push(format!("actions={{{{ {} }}}}", actions.iter().map(|a| format!("{}: () => {}.mutate(undefined)", a.name, a.name)).collect::<Vec<_>>().join(", ")));
    }
    if go {
        props.push(if next { "go={(to) => router.push(to)}".into() } else { "go={(to) => navigate(to)}".into() });
    }
    let space = if props.is_empty() { "" } else { " " };
    lines.extend([format!("  return <{combined}{space}{} />", props.join(" ")), "}".into(), String::new()]);
    let kept: Vec<&str> = lines.iter().enumerate().filter(|(i, l)| !l.is_empty() || *i > 1).map(|(_, l)| l.as_str()).collect();
    kept.join("\n")
}
