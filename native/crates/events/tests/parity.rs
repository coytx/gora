//! The queries against what the original TypeScript read from `agents.db` for the same events. The golden is written from a
//! vitest run of the original code; without it the test says so and passes.
use gora_events::Events;
use serde_json::{Value, json};

const GOLDEN: &str = "/golden/events/golden.json";

/// JSON has one kind of number; serde_json tells `5` from `5.0`.
fn plain(value: &Value) -> Value {
    match value {
        Value::Number(n) => json!(n.as_f64()),
        Value::Array(items) => items.iter().map(plain).collect(),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), plain(v))).collect()),
        other => other.clone(),
    }
}

fn reversed(value: &Value) -> Value {
    let mut items = value.as_array().cloned().unwrap_or_default();
    items.reverse();
    Value::Array(items)
}

#[test]
fn the_queries_return_what_the_original_read() {
    let Ok(text) = std::fs::read_to_string(GOLDEN) else {
        eprintln!("skipped: {GOLDEN} is absent");
        return;
    };
    let golden: Value = serde_json::from_str(&text).unwrap();
    let dir = tempfile::tempdir().unwrap();
    let events = Events::default();
    let call = |method: &str, params: Value| events.call(method, &params, Vec::new()).unwrap();
    call("events.open", json!({ "path": dir.path().join("events.db") }));
    let runs = golden["events"].as_object().unwrap();
    for (run, list) in runs {
        let list = list.as_array().unwrap();
        if list.is_empty() {
            continue;
        }
        let rows: Vec<Value> = list.iter().map(|e| json!([run, e[0], e[1], e[3]])).collect();
        let body: Vec<&str> = list.iter().map(|e| e[2].as_str().unwrap()).collect();
        let answer = events.call("events.append", &json!({ "rows": rows }), body.join("\n").into_bytes()).unwrap();
        assert_eq!(answer.value["inserted"].as_u64().unwrap() as usize, list.len());
    }
    let mut compared = 0;
    for (run, list) in runs {
        let list = list.as_array().unwrap();
        let expected = &golden["expected"][run];
        let same = |what: &str, got: &Value, want: &Value| assert_eq!(plain(got), plain(want), "{what} of {run}");

        let mut after = 0;
        let mut replayed = Vec::new();
        loop {
            let page = call("events.replay", json!({ "runId": run, "afterSeq": after, "limit": 500 }));
            let payloads: Vec<&str> = std::str::from_utf8(&page.body).unwrap().split('\n').collect();
            for (i, seq) in page.value["seqs"].as_array().unwrap().iter().enumerate() {
                after = seq.as_i64().unwrap();
                replayed.push(json!([seq, page.value["types"][i], payloads[i]]));
            }
            if !page.value["more"].as_bool().unwrap() {
                break;
            }
        }
        let stored: Vec<Value> = list.iter().map(|e| json!([e[0], e[1], e[2]])).collect();
        same("replay", &Value::Array(replayed), &Value::Array(stored));

        same("tool events", &call("events.toolEvents", json!({ "runId": run })).value["events"], &expected["toolEvents"]);
        let body = |method: &str, params: Value| -> Value { serde_json::from_slice(&call(method, params).body).unwrap() };
        same("newest tool row", &body("events.newestToolRows", json!({ "runIds": [run] }))["rows"][0], &expected["toolRow"]);

        let live = body(
            "events.liveSteps",
            json!({ "runId": run, "childRunIds": expected["children"], "callsLimit": 480, "outputPayloadMax": 200_000 }),
        );
        let want = &expected["live"];
        same("event count", &live["events"], &want["stats"]["n"]);
        same("last event", &live["last"], &want["stats"]["last"]);
        same("children", &live["childLast"], &want["childLast"]);
        // The original reverses these two in place after reading them.
        same("calls", &reversed(&live["calls"]), &want["calls"]);
        same("words", &reversed(&live["words"]), &want["words"]);
        same("total", &live["total"], &want["total"]);
        same("results", &live["results"], &want["results"]);

        same("usage", &call("events.usage", json!({ "runIds": [run] })).value["usage"][0], &expected["usage"]);
        compared += 1;
    }
    eprintln!("compared {compared} runs, {} events", runs.values().map(|l| l.as_array().unwrap().len()).sum::<usize>());
}
