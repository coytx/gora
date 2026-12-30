//! `extract/project.ts`: finds the project's own services and, when there are two or more, runs the extractor once per
//! service, scopes the keys by unit and links the units. One unit or none: exactly the single extraction.
use super::index::{ExtractOptions, ExtractResult, run, snapshot};
use super::ordered::Ordered;
use crate::js::{self, Obj, str_of};
use crate::keys::{LIMIT_ITEMS, LIMIT_NAME, LOGIC_APPS, LOGIC_CLIENT_CALLS, LOGIC_MAP_EDGES, LOGIC_MAP_NODES, base_key, endpoint_key, endpoint_suffix_match, id_of_key, link_key, path_shape, scope_key, slug, unit_node_key};
use crate::units::{DetectedUnit, Detection, NodeDetectFs, detect_units};
use crate::{jsre, obj};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// The four messages of `structure.units.*` in the language of the owner, with their `{name}` placeholders.
#[derive(Clone, Debug)]
pub struct UnitTexts {
    pub dynamic_routes: String,
    pub unrecognised_warning: String,
    pub no_stack: String,
    pub no_stack_unknown: String,
}

impl UnitTexts {
    pub fn english() -> UnitTexts {
        UnitTexts {
            dynamic_routes: "The routes of this catch-all handler are assembled at run time and cannot be read from the code. They can be described with AI.".into(),
            unrecognised_warning: "Service \"{unit}\" ({stacks}): this stack is not read automatically. Its endpoints and tables can be described in the plan or through an agent report.".into(),
            no_stack: "The project files were scanned but no known stack was recognised. The manifests list: {frameworks}. Endpoints and tables have to be described through an agent report.".into(),
            no_stack_unknown: "The project files were scanned but no known stack was recognised. Endpoints and tables have to be described through an agent report.".into(),
        }
    }
    pub fn russian() -> UnitTexts {
        UnitTexts {
            dynamic_routes: "Маршруты этого общего обработчика собираются во время работы, по коду их не прочитать. Можно описать через ИИ.".into(),
            unrecognised_warning: "Сервис «{unit}» ({stacks}): этот стек не читается автоматически. Эндпоинты и таблицы можно описать в плане или через отчёт агента.".into(),
            no_stack: "Файлы проекта просмотрены, но ни один известный стек не распознан. В манифестах найдено: {frameworks}. Эндпоинты и таблицы нужно описать через отчёт агента.".into(),
            no_stack_unknown: "Файлы проекта просмотрены, но ни один известный стек не распознан. Эндпоинты и таблицы нужно описать через отчёт агента.".into(),
        }
    }
}

fn interpolate(text: &str, params: &[(&str, &str)]) -> String {
    jsre!(r"\{(\w+)\}").replace_all(text, |c: &regex::Captures| params.iter().find(|p| p.0 == &c[1]).map_or_else(|| c[0].to_owned(), |p| p.1.to_owned())).into_owned()
}

pub struct ProjectExtractOptions<'a> {
    pub extract: ExtractOptions<'a>,
    pub texts: UnitTexts,
    /// `None`: detect on disk when `detect` is set.
    pub detection: Option<Detection>,
    /// The TypeScript code detects only when no file system was injected: set it for the real disk.
    pub detect: bool,
}

impl<'a> ProjectExtractOptions<'a> {
    /// What a refresh of a project on disk uses.
    pub fn new(extract: ExtractOptions<'a>, texts: UnitTexts) -> ProjectExtractOptions<'a> {
        ProjectExtractOptions { extract, texts, detection: None, detect: true }
    }
}

/// Rewrites every endpoint/table key found anywhere in a value.
fn scope_deep(v: &mut Value, unit: &str) {
    match v {
        Value::String(s) => {
            if s.starts_with("endpoint:") || s.starts_with("table:") {
                *s = scope_key(s, Some(unit));
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| scope_deep(x, unit)),
        Value::Object(o) => scope_obj(o, unit),
        _ => {}
    }
}

fn scope_obj(o: &mut Obj, unit: &str) {
    o.values_mut().for_each(|x| scope_deep(x, unit));
}

fn detail<'a>(item: &'a Obj, key: &str) -> Option<&'a str> {
    item.get("details").and_then(|d| d.get(key)).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn scope_item(mut item: Obj, unit: &str) -> Obj {
    scope_obj(&mut item, unit);
    let kind = str_of(&item, "kind").to_owned();
    if kind == "link"
        && let (Some(from), Some(to), Some(relation)) = (detail(&item, "from"), detail(&item, "to"), detail(&item, "relation"))
    {
        let key = link_key(from, relation, to);
        item.insert("key".into(), key.into());
    }
    // queues and outside services are project-wide
    if kind != "queue" && kind != "service" {
        item.insert("unit".into(), unit.into());
    }
    item
}

fn is_local(host: &str) -> bool {
    jsre!(r"^(localhost|127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0|host\.docker\.internal)$", "i").is_match(host)
}

fn host_port(url: &str) -> Option<(String, Option<f64>)> {
    let m = jsre!(r"^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?(\[[^\]]+\]|[^/:?#]+)(?::(\d+))?", "i").captures(js::trim(url))?;
    Some((m[1].to_lowercase(), m.get(2).map(|p| js::js_number_str(p.as_str()))))
}

struct Target {
    unit: usize,
    exact: bool,
}

struct Resolver<'a> {
    units: &'a [DetectedUnit],
    by_key: HashMap<&'a str, usize>,
}

impl Resolver<'_> {
    fn host_unit(&self, host: &str, port: Option<f64>) -> Option<Target> {
        if is_local(host) {
            let port = port?;
            let mut hit = self.units.iter().enumerate().filter(|(_, u)| u.ports.iter().any(|&p| f64::from(p) == port));
            return match (hit.next(), hit.next()) {
                (Some((i, _)), None) => Some(Target { unit: i, exact: false }),
                _ => None,
            };
        }
        let h = host.split('.').next().unwrap_or("");
        let s = slug(h);
        self.units.iter().position(|u| u.compose_service.as_deref() == Some(h) || u.key == s).map(|unit| Target { unit, exact: true })
    }

    /// The unit an outgoing call from `from` reaches: by host, by localhost port, by the compose env value, by the env var name.
    fn resolve(&self, from: &DetectedUnit, url_template: Option<&str>, name: Option<&str>, host: Option<&str>) -> Option<Target> {
        let tpl = js::trim(url_template.unwrap_or(""));
        if let Some(t) = host_port(tpl).and_then(|(h, p)| self.host_unit(&h, p)) {
            return Some(t);
        }
        let env = jsre!(r"^\{\$([A-Za-z_]\w*)\}")
            .captures(tpl)
            .and_then(|m| m.get(1).map(|x| x.as_str()))
            .or_else(|| name.filter(|n| jsre!("^[A-Z][A-Z0-9_]*$").is_match(n)));
        if let Some(env) = env {
            let value = from.env.get(env).and_then(Value::as_str).filter(|v| !v.is_empty());
            if let Some(t) = value.and_then(host_port).and_then(|(h, p)| self.host_unit(&h, p)) {
                return Some(t);
            }
            if let Some(m) = jsre!(r"^(.+?)_(?:BASE_)?(?:SERVICE_|INTERNAL_|API_)?(URL|HOST|API|ENDPOINT|URI)$", "i").captures(env) {
                let base = slug(&m[1].replace('_', "-"));
                let service = format!("{base}-service");
                let api = format!("{base}-api");
                let bare = jsre!(r"-(service|api)$").replace(&base, "");
                let hit = self.by_key.get(base.as_str()).copied().or_else(|| self.units.iter().position(|u| u.key == service || u.key == api || u.key == bare));
                if let Some(unit) = hit {
                    return Some(Target { unit, exact: false });
                }
            }
        }
        host.filter(|h| !h.is_empty()).and_then(|h| self.host_unit(h, None))
    }
}

fn path_of_template(tpl: Option<&str>) -> Option<String> {
    let tpl = tpl.filter(|t| !t.is_empty())?;
    let rest = jsre!(r"^\{\$[A-Za-z_]\w*\}").replace(js::trim(tpl), "");
    let rest = jsre!(r"^[a-z][a-z0-9+.-]*:\/\/[^/?#]*", "i").replace(&rest, "");
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    if rest.is_empty() {
        return None;
    }
    Some(if rest.starts_with('/') { rest.to_owned() } else { format!("/{rest}") })
}

/// The endpoints of one unit by method, for matching a called path to exactly one.
#[derive(Default)]
struct Endpoints {
    by_method: HashMap<String, Vec<(String, String)>>,
}

impl Endpoints {
    /// Items of kind endpoint with a method and a path.
    fn add<'a>(&mut self, items: impl Iterator<Item = &'a Obj>) {
        for i in items {
            let (method, path) = (str_of(i, "method"), str_of(i, "path"));
            if str_of(i, "kind") == "endpoint" && !method.is_empty() && !path.is_empty() {
                self.by_method.entry(method.to_owned()).or_default().push((str_of(i, "key").to_owned(), path_shape(path)));
            }
        }
    }

    /// `shape` is compared exactly, then `probe` by suffix.
    fn matched(&self, method: &str, shape: &str, probe: &str) -> Option<String> {
        let list = self.by_method.get(method)?;
        let mut exact = list.iter().filter(|e| e.1 == shape);
        match (exact.next(), exact.next()) {
            (Some(e), None) => return Some(e.0.clone()),
            (Some(_), Some(_)) => return None,
            _ => {}
        }
        let mut loose = list.iter().filter(|e| {
            let key = base_key(&e.0);
            endpoint_suffix_match(probe, &key) || endpoint_suffix_match(&key, probe)
        });
        match (loose.next(), loose.next()) {
            (Some(e), None) => Some(e.0.clone()),
            _ => None,
        }
    }
}

struct UnitRun {
    items: Vec<Obj>,
    logic: Obj,
}

fn array<'a>(o: &'a Obj, key: &str) -> &'a [Value] {
    o.get(key).and_then(Value::as_array).map_or(&[], Vec::as_slice)
}

/// Visits the external steps of a flow, in order, through calls, transactions and branches.
fn each_external(steps: &mut [Value], f: &mut dyn FnMut(&mut Obj)) {
    for s in steps {
        let Some(o) = s.as_object_mut() else { continue };
        match str_of(o, "kind") {
            "external" => f(o),
            "call" | "tx" => {
                if let Some(a) = o.get_mut("steps").and_then(Value::as_array_mut) {
                    each_external(a, f);
                }
            }
            "branch" => {
                for key in ["then", "else"] {
                    if let Some(a) = o.get_mut(key).and_then(Value::as_array_mut) {
                        each_external(a, f);
                    }
                }
            }
            _ => {}
        }
    }
}

fn edge_key(e: &Value) -> String {
    let s = |k: &str| e.get(k).and_then(Value::as_str).unwrap_or("");
    format!("{}>{}>{}", s("from"), s("relation"), s("to"))
}

fn set_edge_id(e: &mut Value) {
    let id = id_of_key(&edge_key(e));
    if let Some(o) = e.as_object_mut() {
        o.insert("id".into(), id.into());
    }
}

struct Links {
    unit: String,
    list: Vec<Obj>,
    keys: HashSet<String>,
}

impl Links {
    fn add(&mut self, from: &str, to: &str, relation: &str, label: &str, evidence: Value, exact: bool) {
        let key = link_key(from, relation, to);
        if !self.keys.insert(key.clone()) {
            return;
        }
        let mut details = obj! { "from": from, "to": to, "relation": relation };
        if !exact {
            details.insert("confidence".into(), json!(0.6));
        }
        self.list.push(obj! {
            "key": key, "kind": "link", "name": js::take(label, LIMIT_NAME), "evidence": Value::Array(vec![evidence]),
            "confidence": if exact { "exact" } else { "likely" }, "origin": "extractor", "details": details, "unit": self.unit.as_str(),
        });
    }
}

fn names_of(items: &[Obj]) -> HashMap<&str, &str> {
    let mut out = HashMap::new();
    for i in items {
        out.entry(str_of(i, "key")).or_insert_with(|| str_of(i, "name"));
    }
    out
}

fn label(names: &HashMap<&str, &str>, key: &str) -> String {
    names.get(key).map_or_else(|| jsre!("^[a-z]+:").replace(key, "").into_owned(), |n| (*n).to_owned())
}

fn first_evidence(o: &Obj) -> Value {
    array(o, "evidence").first().cloned().unwrap_or(Value::Null)
}

/// Links the units to each other (HTTP, queues, shared databases) and drops the outside nodes that are our own units.
fn link_units(runs: &mut [UnitRun], units: &[DetectedUnit], detection_compose: Option<&str>) {
    let resolver = Resolver { units, by_key: units.iter().enumerate().map(|(i, u)| (u.key.as_str(), i)).collect() };
    // endpoints never change below: only links are added and services and links removed
    let endpoints: Vec<Endpoints> = runs
        .iter()
        .map(|r| {
            let mut e = Endpoints::default();
            e.add(r.items.iter());
            e
        })
        .collect();
    let endpoint_names: Vec<HashMap<String, String>> = runs.iter().map(|r| r.items.iter().filter(|i| str_of(i, "kind") == "endpoint").map(|i| (str_of(i, "key").to_owned(), str_of(i, "name").to_owned())).collect()).collect();

    for index in 0..runs.len() {
        let u = &units[index];
        let mut add = Links { unit: u.key.clone(), list: Vec::new(), keys: HashSet::new() };
        let mut flows = match runs[index].logic.get_mut("flows") {
            Some(Value::Array(a)) => std::mem::take(a),
            _ => Vec::new(),
        };
        // HTTP, read from the flows: every outgoing call step with the url it was made to
        let mut resolved: Ordered<usize> = Ordered::default();
        let mut unresolved: HashSet<String> = HashSet::new();
        let mut per_owner: HashMap<String, HashMap<String, Vec<String>>> = HashMap::new();
        {
            let names = names_of(&runs[index].items);
            for flow in &mut flows {
                let Some(entry) = flow.get("entry").filter(|e| e.get("kind").and_then(Value::as_str) == Some("endpoint")) else { continue };
                let owner = entry.get("endpoint").and_then(Value::as_str).unwrap_or("").to_owned();
                let Some(steps) = flow.get_mut("steps").and_then(Value::as_array_mut) else { continue };
                each_external(steps, &mut |s| {
                    let service = str_of(s, "service").to_owned();
                    let template = s.get("urlTemplate").and_then(Value::as_str);
                    let t = resolver.resolve(u, template, None, None);
                    let Some(t) = t.filter(|t| t.unit != index) else {
                        if resolver.resolve(u, template, None, None).is_none() {
                            unresolved.insert(service);
                        }
                        return;
                    };
                    resolved.insert(&service, t.unit);
                    let method = s.get("httpMethod").and_then(Value::as_str).unwrap_or("GET").to_uppercase();
                    let ep = path_of_template(template).and_then(|path| endpoints[t.unit].matched(&method, &path_shape(&path), &base_key(&endpoint_key(&method, &path))));
                    let to = ep.clone().unwrap_or_else(|| unit_node_key(&units[t.unit].key));
                    let list = per_owner.entry(owner.clone()).or_default().entry(service).or_default();
                    if !list.contains(&to) {
                        list.push(to.clone());
                    }
                    let exact = t.exact && ep.is_some();
                    let target = match &ep {
                        Some(ep) => endpoint_names[t.unit].get(ep).cloned().unwrap_or_else(|| jsre!("^[a-z]+:").replace(ep, "").into_owned()),
                        None => units[t.unit].name.clone(),
                    };
                    add.add(&owner, &to, "calls", &format!("{} calls {target}", label(&names, &owner)), first_evidence(s), exact);
                });
            }
        }
        // a link to an outside service that is, by its name, one of our units (the flows did not tell)
        for item in &runs[index].items {
            let key = str_of(item, "key");
            if str_of(item, "kind") != "service" || resolved.contains(key) || unresolved.contains(key) {
                continue;
            }
            if let Some(t) = resolver.resolve(u, None, Some(str_of(item, "name")), detail(item, "host")).filter(|t| t.unit != index) {
                resolved.insert(key, t.unit);
            }
        }
        if !resolved.is_empty() {
            {
                let names = names_of(&runs[index].items);
                for l in &runs[index].items {
                    let Some(to) = detail(l, "to") else { continue };
                    let Some(&target) = resolved.get(to) else { continue };
                    if str_of(l, "kind") != "link" || detail(l, "relation") != Some("calls") {
                        continue;
                    }
                    let from = l.get("details").and_then(|d| d.get("from")).and_then(Value::as_str).unwrap_or("");
                    if !per_owner.get(from).is_some_and(|m| m.contains_key(to)) {
                        add.add(from, &unit_node_key(&units[target].key), "calls", &format!("{} calls {}", label(&names, from), units[target].name), first_evidence(l), false);
                    }
                }
            }
            runs[index].items.retain(|i| {
                let kind = str_of(i, "kind");
                !(kind == "service" && resolved.contains(str_of(i, "key"))) && !(kind == "link" && i.get("details").and_then(|d| d.get("to")).and_then(Value::as_str).is_some_and(|to| resolved.contains(to)))
            });
            // the flows and the map point at the unit (or the matched endpoint) instead of an outside node
            for flow in &mut flows {
                if let Some(steps) = flow.get_mut("steps").and_then(Value::as_array_mut) {
                    each_external(steps, &mut |s| {
                        if let Some(&t) = resolved.get(str_of(s, "service")) {
                            s.insert("service".into(), unit_node_key(&units[t].key).into());
                        }
                    });
                }
            }
            let old = match runs[index].logic.get_mut("edges") {
                Some(Value::Array(a)) => std::mem::take(a),
                _ => Vec::new(),
            };
            let mut edges: Ordered<Value> = Ordered::default();
            let mut put = |e: Value| {
                let k = edge_key(&e);
                if let Some(hit) = edges.get_mut(&k) {
                    let count = js::js_number(hit.get("count")) + js::js_number(e.get("count"));
                    if let Some(o) = hit.as_object_mut() {
                        o.insert("count".into(), js::num(count));
                    }
                } else {
                    let mut e = e;
                    set_edge_id(&mut e);
                    edges.insert(&k, e);
                }
            };
            for e in old {
                let to = e.get("to").and_then(Value::as_str).unwrap_or("").to_owned();
                let Some(&target) = resolved.get(&to) else {
                    put(e);
                    continue;
                };
                let from = e.get("from").and_then(Value::as_str).unwrap_or("");
                let targets = per_owner.get(from).and_then(|m| m.get(&to)).cloned().unwrap_or_else(|| vec![unit_node_key(&units[target].key)]);
                for to in targets {
                    let mut e = e.clone();
                    if let Some(o) = e.as_object_mut() {
                        o.insert("to".into(), to.into());
                    }
                    put(e);
                }
            }
            runs[index].logic.insert("edges".into(), Value::Array(edges.into_values()));
        }
        // queues: a consumer flow of this unit
        for flow in &flows {
            let Some(entry) = flow.get("entry").filter(|e| e.get("kind").and_then(Value::as_str) == Some("consumer")) else { continue };
            let q = entry.get("queue").and_then(Value::as_str).unwrap_or("");
            let item = runs[index].items.iter().find(|i| str_of(i, "key") == q);
            let evidence = item.and_then(|i| array(i, "evidence").first().cloned()).unwrap_or_else(|| json!({ "file": u.manifest_file.as_deref().unwrap_or("package.json"), "line": 1 }));
            let name = item.and_then(|i| i.get("name")).and_then(Value::as_str).unwrap_or(q);
            add.add(&unit_node_key(&u.key), q, "consumes", &format!("{} consumes {name}", u.name), evidence, true);
        }
        runs[index].logic.insert("flows".into(), Value::Array(flows));
        runs[index].items.append(&mut add.list);
    }

    // shared databases: the same compose DB service or the same DATABASE_URL-style var
    for i in 0..runs.len() {
        for j in i + 1..runs.len() {
            let (a, b) = (&units[i], &units[j]);
            let service = a.db_services.iter().find(|s| b.db_services.contains(s));
            let db_var = a.db_vars.iter().find(|v| b.db_vars.contains(v));
            let Some(shared) = service.or(db_var).filter(|s| !s.is_empty()) else { continue };
            let (x, y) = if js::cmp_utf16(&a.key, &b.key).is_lt() { (i, j) } else { (j, i) };
            let (from, to) = (unit_node_key(&units[x].key), unit_node_key(&units[y].key));
            let file = detection_compose.map(str::to_owned).or_else(|| units[x].manifest_file.clone()).unwrap_or_else(|| "package.json".into());
            let item = obj! {
                "key": link_key(&from, "references", &to), "kind": "link", "name": js::take(&format!("{} shares {shared} with {}", units[x].name, units[y].name), LIMIT_NAME),
                "evidence": json!([{ "file": file, "line": 1 }]), "confidence": "likely", "origin": "extractor",
                "details": obj! { "from": from, "to": to, "relation": "references", "confidence": 0.5 }, "unit": units[x].key.as_str(),
            };
            runs[x].items.push(item);
        }
    }
}

/// How the file budget is shared by the units: by size, with a floor; an even split when no size is known.
pub fn share_budget(sizes: &[usize], total: usize) -> (Vec<usize>, Vec<f64>) {
    let n = sizes.len().max(1);
    let sum: usize = sizes.iter().sum();
    if sum == 0 {
        return (sizes.iter().map(|_| (total / n).max(500)).collect(), sizes.iter().map(|_| 1.0 / n as f64).collect());
    }
    const FLOOR: usize = 150;
    let need: Vec<usize> = sizes.iter().map(|&s| ((s as f64 * 1.2).ceil() as usize + 30).max(FLOOR)).collect();
    let files = if need.iter().sum::<usize>() <= total { need } else { sizes.iter().map(|&s| (((total as f64 * s as f64) / sum as f64).floor() as usize).max(FLOOR)).collect() };
    let weight_sum: usize = files.iter().sum();
    let weights = files.iter().map(|&f| f as f64 / weight_sum as f64).collect();
    (files, weights)
}

/// How many items each unit keeps when the total is capped: what a small unit does not need goes to the big ones.
pub fn share_items(counts: &[usize], weights: &[f64], total: usize, floor: usize) -> Vec<usize> {
    let mut caps = vec![0; counts.len()];
    let mut left = total as f64;
    let mut open: Vec<usize> = (0..counts.len()).collect();
    loop {
        let sum: f64 = open.iter().map(|&i| weights[i]).sum();
        let sum = if sum == 0.0 { 1.0 } else { sum };
        let share = |i: usize, left: f64| (floor as f64).max(((left * weights[i]) / sum).floor());
        let fits: Vec<usize> = open.iter().copied().filter(|&i| counts[i] as f64 <= share(i, left)).collect();
        if fits.is_empty() {
            for &i in &open {
                caps[i] = share(i, left) as usize;
            }
            return caps;
        }
        for &i in &fits {
            caps[i] = counts[i];
            left -= counts[i] as f64;
        }
        open.retain(|i| !fits.contains(i));
        if open.is_empty() {
            return caps;
        }
    }
}

#[derive(Default)]
struct Messages(Vec<String>);

impl Messages {
    fn push(&mut self, m: &str) {
        if self.0.len() < 50 && !self.0.iter().any(|w| w == m) {
            self.0.push(js::take(m, 300));
        }
    }
}

fn objects(o: &Obj, key: &str) -> Vec<Obj> {
    array(o, key).iter().filter_map(|v| v.as_object().cloned()).collect()
}

fn extract_units(opts: &ProjectExtractOptions, detection: &Detection) -> Result<ExtractResult, String> {
    let base = &opts.extract;
    let started = base.clock();
    let mut units = detection.units.clone();
    let copies: Vec<String> = detection.worktrees.iter().cloned().chain(detection.copies.iter().map(|c| c.dir.clone())).collect();
    let max_files = base.max_files.unwrap_or(3000);
    let budget_ms = base.budget_ms.unwrap_or(20_000);
    let (files, weights) = share_budget(&units.iter().map(|u| u.size).collect::<Vec<_>>(), max_files);
    let mut warnings = Messages::default();
    let mut truncated = false;
    let mut scanned = 0;
    let mut runs: Vec<UnitRun> = Vec::new();
    let mut stacks: Vec<String> = Vec::new();
    let mut unserialisable = false;
    let mut dynamic = vec![false; units.len()];
    let options = |scope_dirs, exclude_dirs, primary_dir, max_files, budget_ms, clients_only| ExtractOptions {
        root: base.root.clone(),
        fs: base.fs,
        max_files: Some(max_files),
        budget_ms: Some(budget_ms),
        scope_dirs,
        exclude_dirs,
        primary_dir,
        clients_only,
        now: base.now,
    };
    let unit_dirs: Vec<(usize, String)> = units.iter().enumerate().filter(|(_, u)| !u.dir.is_empty()).map(|(i, u)| (i, u.dir.clone())).collect();

    for (index, u) in units.iter_mut().enumerate() {
        let per_ms = ((budget_ms as f64 * weights[index]).floor() as u64).max(3000);
        let mut items: Vec<Obj> = Vec::new();
        let mut logic = snapshot(base.clock(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), Vec::new(), false, Vec::new());
        // the extractor reads TypeScript and Python units; the others are described by the plan or agent reports
        if u.runtime == "node" || u.runtime == "python" {
            let others: Vec<String> = unit_dirs.iter().filter(|(i, _)| *i != index).map(|(_, d)| d.clone()).chain(copies.iter().cloned()).collect();
            let own = (!u.dir.is_empty()).then(|| u.dir.clone());
            let libs = &u.libs;
            let scope = own.clone().map(|d| std::iter::once(d).chain(libs.iter().cloned()).collect());
            let r = run(&options(scope, others, own, files[index], per_ms, false));
            scanned += r.files_scanned;
            truncated |= r.truncated;
            for w in &r.warnings {
                warnings.push(&format!("{}: {w}", u.key));
            }
            for s in r.stacks {
                if !stacks.contains(&s) {
                    stacks.push(s);
                }
            }
            unserialisable |= r.logic_unserialisable;
            items = r.items.into_iter().map(|i| scope_item(i, &u.key)).collect();
            // a catch-all route the extractor could not open stays an endpoint: the service row says why
            let wildcard = |i: &Obj| str_of(i, "kind") == "endpoint" && jsre!(r"\{\.\.\.|\*$").is_match(str_of(i, "path"));
            if items.iter().any(wildcard) {
                dynamic[index] = true;
                for i in &mut items {
                    if wildcard(i) && str_of(i, "summary").is_empty() {
                        i.insert("summary".into(), opts.texts.dynamic_routes.as_str().into());
                    }
                }
            }
            // flows, steps and the map: keys scoped, the client apps come from the separate client pass
            logic = r.logic;
            scope_obj(&mut logic, &u.key);
            logic.insert("apps".into(), json!([]));
            logic.insert("clientCalls".into(), json!([]));
            if let Some(Value::Array(edges)) = logic.get_mut("edges") {
                edges.retain(|e| !e.get("relation").and_then(Value::as_str).is_some_and(|r| r.starts_with("requests")));
                edges.iter_mut().for_each(set_edge_id);
            }
            if !items.is_empty() {
                u.recognised = true;
            }
        }
        runs.push(UnitRun { items, logic });
    }
    // `scope_deep` recurses over the syntax node such a snapshot holds and overflows: the refresh fails there
    if unserialisable {
        return Err("Maximum call stack size exceeded".into());
    }
    // the cap on items is shared after every unit was read
    let counts: Vec<usize> = runs.iter().map(|r| r.items.len()).collect();
    let caps = share_items(&counts, &weights, LIMIT_ITEMS, 200);
    for (i, r) in runs.iter_mut().enumerate() {
        if r.items.len() <= caps[i] {
            continue;
        }
        truncated = true;
        warnings.push(&format!("{}: Truncated: more than {} items", units[i].key, caps[i]));
        r.items.truncate(caps[i]);
    }

    link_units(&mut runs, &units, detection.compose_file.as_deref());

    // the client apps: one pass over everything that is not a backend, matched to the endpoints of all units
    let mut apps: Vec<Obj> = Vec::new();
    let mut client_calls: Vec<Obj> = Vec::new();
    let mut requests: Ordered<Value> = Ordered::default();
    {
        let excluded: Vec<String> = unit_dirs.iter().map(|(_, d)| d.clone()).chain(copies.iter().cloned()).collect();
        // `{...opts}` keeps the caller's scope and primary folder
        let c = run(&options(base.scope_dirs.clone(), excluded, base.primary_dir.clone(), (max_files / 2).max(500), (budget_ms / 2).max(4000), true));
        scanned += c.files_scanned;
        truncated |= c.truncated;
        let mut endpoints = Endpoints::default();
        endpoints.add(runs.iter().flat_map(|r| r.items.iter()));
        apps.extend(objects(&c.logic, "apps").into_iter().take(LOGIC_APPS));
        for mut call in objects(&c.logic, "clientCalls") {
            let own = call.get("endpoint").and_then(Value::as_str).map(str::to_owned);
            let endpoint = own.or_else(|| {
                let (method, shape) = (str_of(&call, "method"), str_of(&call, "pathShape"));
                endpoints.matched(method, shape, &format!("endpoint:{method} {shape}"))
            });
            call.insert("endpoint".into(), endpoint.clone().map_or(Value::Null, Value::from));
            if let Some(to) = endpoint.filter(|e| !e.is_empty()) {
                let from = str_of(&call, "app").to_owned();
                let k = format!("{from}\n{to}");
                if let Some(hit) = requests.get_mut(&k) {
                    let count = js::js_number(hit.get("count")) + 1.0;
                    if let Some(o) = hit.as_object_mut() {
                        o.insert("count".into(), js::num(count));
                    }
                } else {
                    let evidence: Vec<Value> = array(&call, "evidence").iter().take(1).cloned().collect();
                    let id = id_of_key(&format!("{from}>requests>{to}"));
                    requests.insert(&k, json!({ "id": id, "from": from, "to": to, "relation": "requests", "count": 1, "evidence": evidence, "confidence": "exact" }));
                }
            }
            client_calls.push(call);
        }
    }

    // items: the first of a key wins (queues and outside services are shared by the units)
    let mut items: Vec<Obj> = Vec::new();
    let mut keys: HashSet<String> = HashSet::new();
    for r in &mut runs {
        for item in std::mem::take(&mut r.items) {
            if keys.insert(str_of(&item, "key").to_owned()) {
                items.push(item);
            }
        }
    }
    if items.len() > LIMIT_ITEMS {
        items.truncate(LIMIT_ITEMS);
        truncated = true;
        warnings.push(&format!("Truncated: more than {LIMIT_ITEMS} items"));
    }
    for u in &units {
        if !u.recognised {
            let stacks = if u.stacks.is_empty() { "—".to_owned() } else { u.stacks.join(", ") };
            warnings.push(&interpolate(&opts.texts.unrecognised_warning, &[("unit", &u.name), ("stacks", &stacks)]));
        }
    }

    let mut modules: Ordered<Value> = Ordered::default();
    let mut flows: Vec<Value> = Vec::new();
    let mut seen_flows: HashSet<String> = HashSet::new();
    let mut edges: Ordered<Value> = Ordered::default();
    let mut logic_truncated = false;
    let mut logic_warnings: Vec<String> = Vec::new();
    let mut edge_count = 0;
    let mut add_edge = |edges: &mut Ordered<Value>, e: Value| {
        let k = edge_key(&e);
        if !edges.contains(&k) && edge_count < LOGIC_MAP_EDGES {
            edge_count += 1;
            edges.insert(&k, e);
        }
    };
    for mut r in runs {
        let mut take = |key: &str| match r.logic.get_mut(key) {
            Some(Value::Array(a)) => std::mem::take(a),
            _ => Vec::new(),
        };
        for m in take("modules") {
            let k = m.get("key").and_then(Value::as_str).unwrap_or("").to_owned();
            if !modules.contains(&k) {
                modules.insert(&k, m);
            }
        }
        for f in take("flows") {
            if seen_flows.insert(f.get("key").and_then(Value::as_str).unwrap_or("").to_owned()) {
                flows.push(f);
            }
        }
        for e in take("edges") {
            add_edge(&mut edges, e);
        }
        for w in take("warnings") {
            if let Value::String(w) = w
                && !logic_warnings.contains(&w)
            {
                logic_warnings.push(w);
            }
        }
        logic_truncated |= r.logic.get("truncated") == Some(&Value::Bool(true));
    }
    for e in requests.into_values() {
        add_edge(&mut edges, e);
    }
    flows.truncate(LIMIT_ITEMS);
    client_calls.truncate(LOGIC_CLIENT_CALLS);
    logic_warnings.truncate(50);
    let app_nodes = apps.iter().map(|a| Value::from(obj! { "key": str_of(a, "key"), "kind": "app", "label": js::take(str_of(a, "name"), 160), "group": js::take(str_of(a, "dir"), 120) }));
    let nodes: Vec<Value> = app_nodes.chain(modules.into_values()).take(LOGIC_MAP_NODES).collect();
    let unwrap = |v: Vec<Value>| v.into_iter().filter_map(|x| match x { Value::Object(o) => Some(o), _ => None }).collect::<Vec<Obj>>();
    let logic = snapshot(base.clock(), unwrap(flows), apps, client_calls, unwrap(nodes), unwrap(edges.into_values()), logic_truncated, logic_warnings);

    let wire: Vec<Obj> = units
        .iter()
        .zip(&dynamic)
        .map(|(u, &dynamic)| {
            let mut o = u.to_unit();
            if dynamic {
                o.insert("dynamicRoutes".into(), true.into());
            }
            o
        })
        .collect();
    Ok(ExtractResult {
        items,
        stacks,
        files_scanned: scanned,
        truncated,
        warnings: warnings.0,
        duration_ms: base.clock().saturating_sub(started),
        logic,
        logic_unserialisable: false,
        units: Some(wire),
        seen_stacks: Some(detection.seen.clone()),
        copies: (!detection.copies.is_empty()).then(|| detection.copies.iter().map(crate::units::UnitCopy::to_json).collect()),
    })
}

/// What refresh runs. Needs a deep stack: see `extract_project`.
pub(crate) fn run_project(mut opts: ProjectExtractOptions) -> Result<ExtractResult, String> {
    let detection = opts.detection.take().or_else(|| opts.detect.then(|| detect_units(&NodeDetectFs(opts.extract.root.clone()))));
    if let Some(d) = detection.as_ref().filter(|d| d.units.len() >= 2) {
        return extract_units(&opts, d);
    }
    // worktrees and second clones hold the same code again: the plain run does not read them either
    if let Some(d) = &detection {
        let copies: Vec<String> = d.worktrees.iter().cloned().chain(d.copies.iter().map(|c| c.dir.clone())).collect();
        opts.extract.exclude_dirs.extend(copies);
    }
    let mut result = run(&opts.extract);
    if let Some(d) = detection {
        // files were read (or manifests name frameworks) but nothing was recognised: say so
        if result.stacks.is_empty() && (result.files_scanned > 0 || !d.seen.is_empty()) && result.warnings.len() < 50 {
            result.warnings.push(if d.seen.is_empty() { opts.texts.no_stack_unknown.clone() } else { interpolate(&opts.texts.no_stack, &[("frameworks", &d.seen.join(", "))]) });
        }
        result.seen_stacks = Some(d.seen);
    }
    Ok(result)
}
