//! The data layer of a generated screen: the endpoints a screen binds to, as typed TanStack Query hooks (`src/api/<resource>.ts`),
//! and the names the view and the container share. The conventions of the `gora` layer of a node are those of `bindings.ts`.
use crate::jsx::{camel, is_dotted_identifier, pascal, quote};
use gora_canvas::js;
use gora_canvas::{BindKind, BindValue, Board};
use indexmap::IndexSet;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::sync::Arc;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Endpoint {
    pub method: String,
    pub path: String,
    /// `METHOD /path`
    pub reference: String,
}

/// `endpoint:POST /api/orders` to its parts.
pub fn parse_endpoint(bind: &str) -> Option<Endpoint> {
    let s = js::trim(bind);
    let s = match s.strip_prefix("endpoint:") {
        Some(rest) => rest.trim_start_matches(js::is_space),
        None => s,
    };
    let verb_end = s.find(|c: char| !c.is_ascii_alphabetic())?;
    let (method, rest) = s.split_at(verb_end);
    let path = rest.trim_start_matches(js::is_space);
    if method.is_empty() || path.len() == rest.len() || !path.starts_with('/') || path.contains(js::is_space) || path.starts_with("//") || path.contains('\\') {
        return None;
    }
    let method = method.to_ascii_uppercase();
    Some(Endpoint { reference: format!("{method} {path}"), path: path.to_string(), method })
}

fn is_param(segment: &str) -> bool {
    segment.starts_with([':', '[', '{'])
}

fn segments(path: &str) -> Vec<&str> {
    path.split('/').filter(|s| !s.is_empty() && *s != "api").collect()
}

fn singular(w: &str) -> String {
    if let Some(stem) = w.strip_suffix("ies") {
        format!("{stem}y")
    } else if w.ends_with("ss") || w.ends_with("us") {
        w.to_string()
    } else {
        w.strip_suffix('s').unwrap_or(w).to_string()
    }
}

/// The resource of an endpoint: its last fixed path segment (`/api/orders/:id` is `orders`).
pub fn resource_of(e: &Endpoint) -> String {
    camel(segments(&e.path).iter().rev().find(|s| !is_param(s)).copied().unwrap_or("root"), "value")
}

/// `useOrders`, `useOrder`, `useCreateOrder`, `useUpdateOrder`, `useDeleteOrder`.
pub fn hook_name_of(e: &Endpoint) -> String {
    let segs = segments(&e.path);
    let last = segs.iter().rev().find(|s| !is_param(s)).copied().unwrap_or("root");
    let one = segs.last().is_some_and(|s| is_param(s));
    if e.method == "GET" {
        let name = if one { pascal(&singular(last), "Item") } else { pascal(last, "Item") };
        return format!("use{name}");
    }
    let verb = match e.method.as_str() {
        "POST" => "Create".to_string(),
        "DELETE" => "Delete".to_string(),
        "PUT" | "PATCH" => "Update".to_string(),
        other => pascal(&other.to_ascii_lowercase(), "Item"),
    };
    format!("use{verb}{}", pascal(&singular(last), "Item"))
}

/// The action id of a mutation (`createOrder`), what the view's `actions` prop is keyed by.
pub fn action_name_of(e: &Endpoint) -> String {
    let hook = hook_name_of(e);
    let mut chars = hook.chars().skip(3);
    let mut out: String = chars.next().map(|c| c.to_ascii_lowercase()).into_iter().collect();
    out.extend(chars);
    out
}

pub fn row_type_of(resource: &str) -> String {
    format!("{}Row", pascal(resource, "Item"))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DataKind {
    List,
    Object,
}

#[derive(Clone, Debug)]
pub struct DataUse {
    /// The id in the view's `data` prop (`orders`).
    pub id: String,
    pub endpoint: Endpoint,
    pub kind: DataKind,
    pub fields: IndexSet<String>,
}

#[derive(Clone, Debug)]
pub struct ActionUse {
    pub name: String,
    pub endpoint: Endpoint,
}

/// `src/api/client.ts`: the one fetch wrapper.
pub const API_CLIENT: &str = r#"// @gora-generated: the request helpers of the generated hooks
const base = (typeof process !== "undefined" ? process.env.NEXT_PUBLIC_API_URL : undefined) ?? ""

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${base}${path}`, { method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status}`)
  return (res.status === 204 ? undefined : await res.json()) as T
}
"#;

const TODO: &str = "// TODO(server): this request is planned, the server task has not built it yet\n";

/// The text of `src/api/<resource>.ts`.
pub fn api_file(resource: &str, reads: &[&DataUse], actions: &[&ActionUse], planned: &HashSet<&str>) -> String {
    let mut lines: Vec<String> = vec![
        "// @gora-generated: typed hooks for the endpoints the designed screens bind to (regenerate, do not edit)".into(),
        "import { useMutation, useQuery, useQueryClient } from \"@tanstack/react-query\"".into(),
        "import { request } from \"./client\"".into(),
        String::new(),
    ];
    let mut fields: IndexSet<&str> = reads.iter().flat_map(|r| r.fields.iter().map(String::as_str)).collect();
    fields.sort_by(|a, b| js::cmp_utf16(a, b));
    if !fields.is_empty() {
        lines.push(format!("export interface {} {{", row_type_of(resource)));
        lines.extend(fields.iter().map(|f| format!("  {f}?: string")));
        lines.extend(["}".into(), String::new()]);
    }
    let key = quote(resource);
    let mut seen: HashSet<String> = HashSet::new();
    let todo = |e: &Endpoint| if planned.contains(e.reference.as_str()) { TODO } else { "" };
    for r in reads {
        let name = hook_name_of(&r.endpoint);
        if !seen.insert(name.clone()) {
            continue;
        }
        let ty = match (fields.is_empty(), r.kind) {
            (true, _) => "unknown".to_string(),
            (false, DataKind::List) => format!("{}[]", row_type_of(resource)),
            (false, DataKind::Object) => row_type_of(resource),
        };
        lines.push(format!("{}export function {name}() {{", todo(&r.endpoint)));
        lines.push(format!("  return useQuery<{ty}>({{ queryKey: [{key}], queryFn: () => request<{ty}>(\"GET\", {}) }})", quote(&r.endpoint.path)));
        lines.extend(["}".into(), String::new()]);
    }
    for a in actions {
        let mut chars = a.name.chars();
        let first: String = chars.next().map(|c| c.to_ascii_uppercase()).into_iter().collect();
        let name = format!("use{first}{}", chars.as_str());
        if !seen.insert(name.clone()) {
            continue;
        }
        lines.push(format!("{}export function {name}() {{", todo(&a.endpoint)));
        lines.push("  const client = useQueryClient()".into());
        lines.push(format!(
            "  return useMutation({{ mutationFn: (body?: unknown) => request<unknown>({}, {}, body), onSuccess: () => client.invalidateQueries({{ queryKey: [{key}] }}) }})",
            quote(&a.endpoint.method),
            quote(&a.endpoint.path)
        ));
        lines.extend(["}".into(), String::new()]);
    }
    let mut out = lines.join("\n");
    out.truncate(out.trim_end_matches(js::is_space).len());
    out.push('\n');
    out
}

fn filled(s: &Option<String>) -> Option<&String> {
    s.as_ref().filter(|s| !s.is_empty())
}

/// `gora.bind` in either shape (an object of the links core, a bare field name) to the flat one the emitter reads: the new bind and data.
fn flat_bind(bind: &BindValue, data: Option<&Map<String, Value>>) -> Option<(Option<BindValue>, Map<String, Value>)> {
    let mut data = data.cloned().unwrap_or_default();
    match bind {
        BindValue::Key(key) => {
            let method = ["GET", "POST", "PUT", "PATCH", "DELETE"].iter().any(|m| key.eq_ignore_ascii_case(m));
            if !is_dotted_identifier(key) || method {
                return None;
            }
            data.insert("read".into(), Value::String(key.clone()));
            Some((None, data))
        }
        BindValue::Bind(b) => {
            let row = filled(&b.item).or_else(|| filled(&b.path));
            if b.kind == BindKind::List {
                if let Some(id) = filled(&b.data) {
                    data.insert("list".into(), Value::String(id.clone()));
                    if data.get("id").is_none_or(Value::is_null) {
                        data.insert("id".into(), Value::String(id.clone()));
                    }
                }
            } else if matches!(b.kind, BindKind::Value | BindKind::Field)
                && let Some(row) = row
            {
                data.insert("read".into(), Value::String(row.clone()));
                if let Some(id) = filled(&b.data) {
                    data.insert("id".into(), Value::String(id.clone()));
                }
                if filled(&b.endpoint).is_none() || filled(&b.item).is_some() {
                    return Some((None, data));
                }
            }
            Some((filled(&b.endpoint).map(|e| BindValue::Key(e.clone())), data))
        }
    }
}

/// The document converted once, so both shapes of a binding generate the same code. Boards that need nothing are shared.
pub fn flatten_binds(boards: &[Arc<Board>]) -> Vec<Arc<Board>> {
    boards
        .iter()
        .map(|board| {
            let mut out = Arc::clone(board);
            for (i, n) in board.nodes.iter().enumerate() {
                let Some(gora) = n.gora.as_deref() else { continue };
                let Some((bind, data)) = gora.bind.as_ref().and_then(|b| flat_bind(b, gora.data.as_ref())) else { continue };
                if let Some(node) = Arc::make_mut(&mut out).nodes.get_mut(i)
                    && let Some(g) = node.gora.as_deref_mut()
                {
                    g.bind = bind;
                    g.data = Some(data);
                }
            }
            out
        })
        .collect()
}
