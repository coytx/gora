//! The same operations as the TypeScript bench, on the same events, median of 5 after a warm-up run.
use gora_events::{EventStore, Events, LiveStepsRequest, NewEvent};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Instant;

type Row = (String, i64, String, String, i64);

fn median(mut times: Vec<f64>) -> f64 {
    times.sort_by(f64::total_cmp);
    times[times.len() / 2]
}

fn report<S>(name: &str, mut setup: impl FnMut() -> S, mut work: impl FnMut(&mut S)) {
    work(&mut setup());
    let times = (0..5)
        .map(|_| {
            let mut state = setup();
            let start = Instant::now();
            work(&mut state);
            start.elapsed().as_secs_f64() * 1e3
        })
        .collect();
    println!("RS {name}: {:.2} ms", median(times));
}

fn fresh(path: &Path) -> EventStore {
    for tail in ["", "-wal", "-shm"] {
        let _ = std::fs::remove_file(format!("{}{tail}", path.display()));
    }
    EventStore::open(path).unwrap().store
}

fn events(rows: &[Row]) -> Vec<NewEvent<'_>> {
    rows.iter().map(|(run_id, seq, kind, payload, at)| NewEvent { run_id, seq: *seq, kind, payload, at: *at }).collect()
}

fn fill(store: &mut EventStore, rows: &[Row], batch: usize) {
    for chunk in events(rows).chunks(batch) {
        store.append(chunk).unwrap();
        store.commit().unwrap();
    }
}

fn main() {
    let text = std::fs::read_to_string("/golden/events/bench.jsonl").unwrap();
    let rows: Vec<Row> = text.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    let path = Path::new("/dev/shm/rs.db");
    for batch in [1, 20] {
        report(&format!("append {} events (commit per batch of {batch})", rows.len()), || fresh(path), |store| fill(store, &rows, batch));
    }
    let mut store = fresh(path);
    fill(&mut store, &rows, 500);
    report("replay of the long run (pages of 500)", || (), |_| {
        let mut after = 0;
        loop {
            let page = store.replay("run-0", after, 500, 8 << 20).unwrap();
            match page.seqs.last() {
                Some(seq) if page.more => after = *seq,
                _ => break,
            }
        }
    });
    let request = |run_id| LiveStepsRequest { run_id, child_run_ids: &[], calls_limit: 480, output_payload_max: 200_000, result_ids: &[], results_from: None };
    report("live steps of the long run (rows only)", || (), |_| { store.live_steps(&request("run-0")).unwrap(); });
    report("live steps of a short run (rows only)", || (), |_| { store.live_steps(&request("run-5")).unwrap(); });
    report("newest tool step of 24 runs", || (), |_| (0..24).for_each(|r| { store.newest_tool_row(&format!("run-{r}")).unwrap(); }));
    report("usage of 24 runs", || (), |_| (0..24).for_each(|r| { store.usage(&format!("run-{r}")).unwrap(); }));
    report("tool events of the long run (recovery)", || (), |_| { store.tool_events("run-0").unwrap(); });
    report("one retention step (2000 events)", || { let mut s = fresh(path); fill(&mut s, &rows, 500); s }, |s| { s.remove(&["run-0".to_owned()], 2000).unwrap(); });

    // Through the method table and the writer thread: what a sender waits for, the group commit included.
    drop(store);
    drop(fresh(path));
    let service = Events::default();
    service.call("events.open", &json!({ "path": path }), Vec::new()).unwrap();
    let call = |method: &str, params: Value, body: Vec<u8>| service.call(method, &params, body).unwrap();
    let mut latencies = Vec::new();
    for chunk in rows.chunks(20).take(100) {
        let meta: Vec<Value> = chunk.iter().map(|r| json!([r.0, r.1, r.2, r.4])).collect();
        let body = chunk.iter().map(|r| r.3.as_str()).collect::<Vec<_>>().join("\n").into_bytes();
        let start = Instant::now();
        call("events.append", json!({ "rows": meta }), body);
        latencies.push(start.elapsed().as_secs_f64() * 1e3);
    }
    println!("RS append of 20 events until committed (median of 100): {:.2} ms", median(latencies));
}
