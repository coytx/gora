//! The structure view, processes and scanner gaps against dumps of the TypeScript (`/golden/scan-flows`).
use gora_jsval::stringify;
use gora_scan::structure::gaps::{mask, report, source, store, upstream};
use gora_scan::structure::i18n::{Catalog, KeyTranslate, Translate};
use gora_scan::structure::view::{ProjectState, Stored, draft_mode_of, resolve_endpoint_ref};
use gora_scan::structure::{collate, processes, schema, shapes, tim_sort};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const DIR: &str = "/golden/scan-flows";

fn read(name: &str) -> Option<Value> {
    let Ok(raw) = std::fs::read_to_string(format!("{DIR}/{name}")) else {
        eprintln!("skipped: {DIR}/{name} is absent");
        return None;
    };
    Some(serde_json::from_str(&raw).expect("golden json"))
}

fn str_of(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn items(v: &Value) -> &[Value] {
    v.as_array().map_or(&[], Vec::as_slice)
}

/// Counts differences by kind and keeps the first ones to show.
#[derive(Default)]
struct Diffs {
    compared: BTreeMap<String, (usize, usize)>,
    shown: Vec<String>,
}

impl Diffs {
    fn check(&mut self, kind: &str, name: &str, got: &str, want: &str) {
        let slot = self.compared.entry(kind.to_owned()).or_default();
        slot.0 += 1;
        if got != want {
            slot.1 += 1;
            if self.shown.len() < 8 {
                let at = got.bytes().zip(want.bytes()).take_while(|(a, b)| a == b).count();
                let from = (0..=at.saturating_sub(120)).rev().find(|&i| got.is_char_boundary(i) && want.is_char_boundary(i)).unwrap_or(0);
                let cut = |s: &str| s[from..].chars().take(260).collect::<String>();
                self.shown.push(format!("{kind} {name}\n  rust {}\n  ts   {}", cut(got), cut(want)));
            }
        }
    }

    fn finish(self) {
        for (kind, (n, bad)) in &self.compared {
            println!("{kind}: compared {n}, {bad} differ");
        }
        for s in &self.shown {
            println!("{s}");
        }
        assert!(self.compared.values().all(|c| c.1 == 0), "differences from the TypeScript");
    }
}

fn stored_of(v: &Value) -> Stored<'_> {
    let get = |k: &str| v.get(k).and_then(Value::as_str);
    Stored {
        source: get("source").unwrap_or("main"),
        mode: get("mode"),
        plan: get("plan"),
        snapshot: get("snapshot"),
        logic: get("logic"),
        code_index: get("codeIndex"),
        overlays: items(&v["overlays"]).iter().map(|p| (str_of(&p[0]), str_of(&p[1]))).collect(),
        reported: get("reported"),
        claims: get("claims"),
        groups: get("groups"),
        notes: get("notes"),
        processes: get("processes"),
    }
}

#[test]
fn views() {
    let Some(catalogs) = read("catalogs.json") else { return };
    let mut names: Vec<_> = std::fs::read_dir(format!("{DIR}/views")).expect("views").flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    let mut d = Diffs::default();
    for name in names {
        let case = read(&format!("views/{name}")).expect("case");
        let want = &case["expected"];
        let now = case["now"].as_f64().unwrap_or(0.0);
        let active: Vec<&str> = items(&case["active"]).iter().map(str_of).collect();
        let active = |chat: &str| active.contains(&chat);
        let locale = str_of(&case["locale"]);
        let catalog = catalogs.get(locale).and_then(|c| Catalog::from_json(&c.to_string()));
        let t: &dyn Translate = match &catalog {
            Some(c) => c,
            None => &KeyTranslate,
        };
        let state = ProjectState::parse(&stored_of(&case["stored"]));
        let view = state.view(now, &active);
        d.check("view", &name, &stringify(&Value::Object(view.clone())), &stringify(&want["view"]));
        let queried = state.query_view(now, &active);
        for (key, flow) in items(&case["flowKeys"]).iter().zip(items(&want["flows"])) {
            d.check("flow", &format!("{name} {}", str_of(key)), &stringify(&Value::Object(state.flow_view(&queried, str_of(key), now))), &stringify(flow));
        }
        d.check("map", &name, &stringify(&Value::Object(state.map(&queried))), &stringify(&want["map"]));
        let got = state.process_views(&queried, true, now, t);
        let wanted = items(&want["processes"]);
        d.check("process count", &name, &got.len().to_string(), &wanted.len().to_string());
        for (g, w) in got.iter().zip(wanted) {
            d.check("process", &format!("{name} {}", str_of(&w["id"])), &stringify(g), &stringify(w));
        }
        for seed in items(&want["seeds"]) {
            let got = processes::auto_seed(items(&Value::Object(view.clone())["items"]), str_of(&seed[0]), t).map(|s| {
                let endpoints: Vec<Value> = s.endpoints.iter().map(|e| json!({"ref": e.reference, "label": e.label})).collect();
                json!({"name": s.name, "summary": s.summary, "endpoints": endpoints})
            });
            d.check("auto seed", &name, &stringify(&got.unwrap_or(Value::Null)), &stringify(&seed[1]));
        }
        for r in items(&want["resolve"]) {
            let got = resolve_endpoint_ref(&view, str_of(&r[0])).map_or(Value::Null, Value::from);
            d.check("resolve", &format!("{name} {}", str_of(&r[0])), &stringify(&got), &stringify(&r[1]));
        }
        d.check("draft mode", &name, draft_mode_of(state.snapshot.as_ref()), str_of(&want["draftMode"]));
    }
    d.finish();
}

#[test]
fn translations() {
    let (Some(catalogs), Some(golden)) = (read("catalogs.json"), read("i18n.json")) else { return };
    let mut d = Diffs::default();
    let keys: Vec<&str> = items(&golden["keys"]).iter().map(str_of).collect();
    for (locale, per_key) in golden["out"].as_object().into_iter().flatten() {
        let catalog = Catalog::from_json(&catalogs[locale.as_str()].to_string()).expect("catalog");
        for (key, expected) in keys.iter().zip(items(per_key)) {
            for (count, want) in items(&golden["counts"]).iter().zip(items(expected)) {
                let count = count.as_u64().unwrap_or(0);
                let got = catalog.t(key, &[("count", count), ("planned", (count * 7) % 1300)]);
                d.check("translation", &format!("{locale} {key} {count}"), &got, str_of(want));
            }
        }
    }
    d.finish();
}

#[test]
fn sorting_and_collation() {
    let (Some(sorts), Some(coll)) = (read("sort.json"), read("collate.json")) else { return };
    let mut d = Diffs::default();
    for (i, case) in items(&sorts).iter().enumerate() {
        let input: Vec<Option<i64>> = items(&case["input"]).iter().map(Value::as_i64).collect();
        let order = tim_sort::js_order(input.len(), |a, b| matches!((input[a], input[b]), (Some(x), Some(y)) if x < y));
        d.check("sort", &format!("case {i} len {}", input.len()), &json!(order).to_string(), &case["order"].to_string());
    }
    let sorted: Vec<&str> = items(&coll["sorted"]).iter().map(str_of).collect();
    for w in sorted.windows(2) {
        let order = collate::locale_compare(w[0], w[1]);
        d.check("collation neighbours", &format!("{:?} {:?}", w[0], w[1]), if order.is_gt() { "greater" } else { "ok" }, "ok");
    }
    for p in items(&coll["pairs"]) {
        let got = collate::locale_compare(str_of(&p[0]), str_of(&p[1])) as i64;
        d.check("collation pairs", &format!("{:?} {:?}", str_of(&p[0]), str_of(&p[1])), &got.to_string(), &p[2].to_string());
    }
    d.finish();
}

#[test]
fn stored_values() {
    let Some(cases) = read("schemas.json") else { return };
    let mut d = Diffs::default();
    for (i, c) in items(&cases).iter().enumerate() {
        let (name, raw) = (str_of(&c[0]), Some(str_of(&c[1])));
        let object = |o: Option<serde_json::Map<String, Value>>| o.map_or(Value::Null, Value::Object);
        let got = match name {
            "mode" => Value::Bool(shapes::is_enabled(raw)),
            "plan" => object(shapes::load_plan(raw)),
            "snapshot" => object(shapes::load_snapshot(raw)),
            "reported" => object(shapes::load_reported(raw)),
            "claims" => Value::Object(shapes::load_claims(raw)),
            "logic" => object(shapes::load_logic(raw)),
            "notes" => Value::Object(shapes::load_notes(raw)),
            "processes" => Value::Object(shapes::load_processes(raw)),
            "groups" => raw.and_then(schema::parse_json).map(|v| gora_scan::groups::parse_groups_state(&v)).unwrap_or_default().to_json(),
            _ => continue,
        };
        d.check(&format!("schema {name}"), &format!("case {i}"), &stringify(&got), str_of(&c[2]));
    }
    d.finish();
}

fn all_of(line: &str) -> [String; 4] {
    let short = gora_scan::js::take(gora_scan::js::trim(line), 800);
    [mask::mask_secrets(line, "***"), mask::mask_secrets(line, "\"…\""), mask::normalize_signature(&short), mask::strip_signature(line)]
}

#[test]
fn gap_texts() {
    let Some(golden) = read("gaps-text.json") else { return };
    let mut d = Diffs::default();
    for case in items(&golden["generated"]) {
        let line = str_of(&case[0]);
        for (i, got) in all_of(line).iter().enumerate() {
            d.check(["mask", "mask quoted", "normalize", "strip"][i], &format!("{line:?}"), got, str_of(&case[i + 1]));
        }
    }
    for case in items(&golden["langs"]) {
        d.check("language", str_of(&case[0]), &source::language_of(str_of(&case[0])), str_of(&case[1]));
    }
    for case in items(&golden["real"]) {
        let Ok(bytes) = std::fs::read(str_of(&case[0])) else { continue };
        let mut h = Sha256::new();
        for line in String::from_utf8_lossy(&bytes).split('\n') {
            for out in all_of(line) {
                h.update(out.as_bytes());
                h.update([1]);
            }
        }
        let hex: String = h.finalize().iter().map(|b| format!("{b:02x}")).collect();
        d.check("source file", str_of(&case[0]), &hex, str_of(&case[1]));
    }
    d.finish();
}

fn strings(v: &Value) -> Vec<String> {
    items(v).iter().map(|s| str_of(s).to_owned()).collect()
}

#[test]
fn gap_session() {
    let Some(golden) = read("gaps-session.json") else { return };
    let mut d = Diffs::default();
    let mut raw: Option<String> = None;
    for (i, op) in items(&golden["ops"]).iter().enumerate() {
        let mut state = store::load(raw.as_deref());
        let now = op["now"].as_f64().unwrap_or(0.0);
        let kind = str_of(&op["op"]);
        let mut write = true;
        match kind {
            "sync" => {
                let input = &op["input"];
                let roots: Vec<&str> = items(&input["roots"]).iter().map(str_of).collect();
                let input = store::SyncInput { project_id: str_of(&input["projectId"]), project_name: str_of(&input["projectName"]), roots: &roots, now: input["now"].as_f64().unwrap_or(0.0) };
                let list: Vec<_> = items(&op["items"]).iter().filter_map(Value::as_object).collect();
                let out = store::sync(&mut state, &input, &list).expect("sync");
                write = out.changed;
                d.check("sync result", &format!("op {i}"), &json!({"patterns": out.patterns, "open": out.open}).to_string(), &op["result"].to_string());
            }
            "status" => {
                write = store::set_status(&mut state, str_of(&op["id"]), str_of(&op["status"]));
                d.check("status result", &format!("op {i}"), &write.to_string(), &op["result"].to_string());
            }
            "remote" => {
                let stacks: Vec<Vec<String>> = items(&op["patterns"]).iter().map(|p| strings(&p["stacks"])).collect();
                let remote: Vec<_> = items(&op["patterns"]).iter().zip(&stacks).map(|(p, s)| remote_pattern(p, s)).collect();
                store::apply_remote_patterns(&mut state, str_of(&op["install"]), &remote, now).expect("remote");
            }
            "example" => {
                let p = &op["input"];
                let stacks = strings(&p["stacks"]);
                store::apply_remote_example(&mut state, str_of(&op["install"]), &remote_pattern(p, &stacks), str_of(&p["file"]), str_of(&p["snippet"]), now).expect("example");
            }
            _ => {}
        }
        if write {
            raw = Some(stringify(&Value::Object(state)));
        }
        let hex: String = Sha256::digest(raw.as_deref().unwrap_or("").as_bytes()).iter().map(|b| format!("{b:02x}")).collect();
        d.check(&format!("state after {kind}"), &format!("op {i}"), &hex, str_of(&op["state"]));
    }
    d.check("final state", "", raw.as_deref().unwrap_or(""), str_of(&golden["final"]));
    let state = store::load(golden["final"].as_str());
    for l in items(&golden["listed"]) {
        let got = store::list_gaps(&state, l[0].as_str());
        d.check("list", str_of(&l[0]), &stringify(&Value::Object(got)), str_of(&l[1]));
    }
    let views = store::list_gaps(&state, None);
    for (view, want) in items(&views["gaps"]).iter().zip(items(&golden["reports"])) {
        d.check("report", str_of(&want[0]), &report::gap_report(view.as_object().expect("view")), str_of(&want[1]));
    }
    for r in items(&golden["extraReports"]) {
        d.check("report", "extra", &report::gap_report(r[0].as_object().expect("view")), str_of(&r[1]));
    }
    let state = store::load(golden["upstreamState"].as_str());
    let pending = upstream::pending_patterns(&state);
    d.check("pending", "", &json!(pending.iter().map(|p| p["id"].clone()).collect::<Vec<_>>()).to_string(), &golden["pending"].to_string());
    let anonymous = upstream::anonymous_payload(&pending, "aaaaaaaa-0000-4000-8000-000000000001", "1.2.3");
    d.check("anonymous payload", "", &stringify(&Value::Object(anonymous)), str_of(&golden["anonymous"]));
    for e in items(&golden["examples"]) {
        let p = items(&state["patterns"]).iter().filter_map(Value::as_object).find(|p| p["id"] == e[0]).expect("pattern");
        let got = upstream::example_payload(p, e[1].as_u64().unwrap_or(0) as usize, "aaaaaaaa-0000-4000-8000-000000000001", "1.2.3");
        d.check("example payload", str_of(&e[0]), &stringify(&got.map_or(Value::Null, Value::Object)), str_of(&e[2]));
    }
    d.finish();
}

fn remote_pattern<'a>(p: &'a Value, stacks: &'a [String]) -> store::RemotePattern<'a> {
    store::RemotePattern {
        kind: str_of(&p["kind"]),
        language: str_of(&p["language"]),
        stacks,
        signature: str_of(&p["signature"]),
        count: p["count"].as_f64().unwrap_or(0.0),
        projects: p["projects"].as_f64().unwrap_or(0.0),
    }
}

#[test]
fn gap_payloads() {
    let Some(cases) = read("gaps-payloads.json") else { return };
    let mut d = Diffs::default();
    for (i, c) in items(&cases).iter().enumerate() {
        let value: Value = serde_json::from_str(str_of(&c[1])).expect("payload");
        let got = if c[0].as_bool() == Some(true) { upstream::parse_example_payload(value) } else { upstream::parse_payload(value) };
        let got = got.map_or_else(|| "null".to_owned(), |v| stringify(&v));
        d.check("payload", &format!("case {i}"), &got, c[2].as_str().unwrap_or("null"));
    }
    d.finish();
}

fn endpoint_refs(v: &Value) -> Vec<processes::EndpointRef> {
    items(v).iter().map(|e| processes::EndpointRef { reference: str_of(&e["ref"]).to_owned(), label: e["label"].as_str().map(str::to_owned) }).collect()
}

/// The stored string holds lone halves of surrogate pairs where a `slice` cut one; Rust drops the half.
fn without_lone_surrogates(s: &str) -> String {
    let mut out = s.to_owned();
    for unit in 0xd800..=0xdfff_u32 {
        out = out.replace(&format!("\\u{unit:04x}"), "");
    }
    out
}

#[test]
fn process_edits() {
    let Some(sessions) = read("process-ops.json") else { return };
    let mut d = Diffs::default();
    for (s, ops) in items(&sessions).iter().enumerate() {
        let mut raw: Option<String> = None;
        for (i, op) in items(ops).iter().enumerate() {
            let mut state = shapes::load_processes(raw.as_deref());
            let now = op["now"].as_f64().unwrap_or(0.0);
            let id = str_of(&op["id"]);
            let kind = str_of(&op["op"]);
            let mut write = false;
            let result = match kind {
                "upsert" => {
                    let input = &op["input"];
                    let input = processes::Upsert {
                        id: str_of(&input["id"]).to_owned(),
                        name: str_of(&input["name"]).to_owned(),
                        summary: input["summary"].as_str().map(str::to_owned),
                        endpoints: endpoint_refs(&input["endpoints"]),
                    };
                    match processes::upsert_process(&mut state, &input, str_of(&op["source"]), now) {
                        Ok((created, row)) => {
                            write = true;
                            json!({"created": created, "process": row})
                        }
                        Err(e) => json!({"error": e}),
                    }
                }
                "remove" => match processes::remove_process(&mut state, id, str_of(&op["by"]) == "agent", now) {
                    Ok(processes::Removal::Removed) => {
                        write = true;
                        json!("removed")
                    }
                    Ok(processes::Removal::Missing) => json!("missing"),
                    Ok(processes::Removal::Owner) => json!("owner"),
                    Err(e) => json!({"error": e}),
                },
                _ => {
                    let patch = &op["patch"];
                    let seed = op["seed"].as_object().map(|x| processes::Seed {
                        name: str_of(&x["name"]).to_owned(),
                        summary: str_of(&x["summary"]).to_owned(),
                        endpoints: endpoint_refs(&x["endpoints"]),
                    });
                    match processes::owner_edit_process(&mut state, id, patch["ownerName"].as_str(), patch["hidden"].as_bool(), seed.as_ref(), now) {
                        Ok(done) => {
                            write = done;
                            json!(done)
                        }
                        Err(e) => json!({"error": e}),
                    }
                }
            };
            if write {
                raw = Some(stringify(&Value::Object(state)));
            }
            d.check(&format!("{kind} result"), &format!("session {s} op {i}"), &stringify(&result), &without_lone_surrogates(str_of(&op["result"])));
            let want = op["state"].as_str().map(without_lone_surrogates);
            d.check(&format!("state after {kind}"), &format!("session {s} op {i}"), raw.as_deref().unwrap_or(""), want.as_deref().unwrap_or(""));
        }
    }
    d.finish();
}
