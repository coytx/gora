//! Behaviour of the log itself: idempotence, group commit, a crashed process, retention, the method table.
use gora_events::{EventStore, Events, EventsService, NewEvent};
use serde_json::{Value, json};
use std::path::Path;
use std::time::{Duration, Instant};

fn event<'a>(run: &'a str, seq: i64, kind: &'a str, payload: &'a str) -> NewEvent<'a> {
    NewEvent { run_id: run, seq, kind, payload, at: 1_000 + seq }
}

fn open(path: &Path) -> EventStore {
    EventStore::open(path).unwrap().store
}

#[test]
fn a_batch_sent_twice_is_stored_once_and_a_different_row_is_a_conflict() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("events.db"));
    let batch = [event("a", 1, "start", r#"{"type":"start"}"#), event("a", 2, "finish", r#"{"type":"finish"}"#)];
    assert_eq!(store.append(&batch).unwrap().inserted, 2);
    let again = store.append(&batch).unwrap();
    assert_eq!((again.inserted, again.duplicates, again.conflicts.len()), (0, 2, 0));
    let other = store.append(&[event("a", 2, "error", "{}")]).unwrap();
    assert_eq!(other.conflicts, vec![("a".to_owned(), 2)]);
    store.commit().unwrap();
    assert_eq!(store.heads(i64::MAX, None, 10).unwrap()[0].events, 2);
}

#[test]
fn a_bad_row_keeps_the_whole_batch_out() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("events.db"));
    assert!(store.append(&[event("a", 1, "start", "{}"), event("a", 2, "x", "{\n}")]).is_err());
    assert!(store.append(&[event("", 1, "start", "{}")]).is_err());
    assert!(store.append(&[event("a", -1, "start", "{}")]).is_err());
    store.commit().unwrap();
    assert!(store.replay("a", 0, 10, 100).unwrap().seqs.is_empty());
}

#[test]
fn replay_pages_by_rows_and_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("events.db"));
    let big = format!("\"{}\"", "x".repeat(100));
    store.append(&(1..=5).map(|seq| event("a", seq, "t", &big)).collect::<Vec<_>>()).unwrap();
    let page = store.replay("a", 0, 2, 1 << 20).unwrap();
    assert_eq!((page.seqs.clone(), page.more), (vec![1, 2], true));
    assert_eq!(page.lines, format!("{big}\n{big}").into_bytes());
    let by_size = store.replay("a", 2, 10, 150).unwrap();
    assert_eq!((by_size.seqs, by_size.more), (vec![3], true));
    let rest = store.replay("a", 3, 10, 10).unwrap();
    assert_eq!((rest.seqs, rest.more), (vec![4], true));
    assert!(!store.replay("a", 4, 10, 1 << 20).unwrap().more);
}

#[test]
fn retention_removes_in_bounded_steps() {
    let dir = tempfile::tempdir().unwrap();
    let mut store = open(&dir.path().join("events.db"));
    for run in ["old1", "old2"] {
        let events: Vec<_> = (1..=3).map(|seq| event(run, seq, "t", "{}")).collect();
        store.append(&events).unwrap();
    }
    store.append(&[NewEvent { run_id: "new", seq: 1, kind: "t", payload: "{}", at: 9_000 }]).unwrap();
    let due: Vec<String> = store.heads(5_000, None, 10).unwrap().into_iter().map(|h| h.run_id).collect();
    assert_eq!(due, ["old1", "old2"]);
    let first_page = store.heads(5_000, None, 1).unwrap();
    let cursor = gora_events::HeadCursor { last_at: first_page[0].last_at, run_id: first_page[0].run_id.clone() };
    assert_eq!(store.heads(5_000, Some(&cursor), 10).unwrap()[0].run_id, "old2");
    let first = store.remove(&due, 4).unwrap();
    assert_eq!((first.runs_done, first.events), (1, 4));
    assert_eq!(store.heads(5_000, None, 10).unwrap()[0].events, 2);
    let second = store.remove(&due[first.runs_done..], 4).unwrap();
    assert_eq!((second.runs_done, second.events), (1, 2));
    assert_eq!(store.heads(i64::MAX, None, 10).unwrap().len(), 1);
}

#[test]
fn an_append_is_answered_after_the_commit_and_survives_a_killed_writer() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.db");
    let events = Events::default();
    assert_eq!(events.call("events.flush", &json!({}), vec![]).unwrap_err().code(), "EVENTS_NOT_OPEN");
    events.call("events.open", &json!({ "path": path }), vec![]).unwrap();
    let started = Instant::now();
    let answer = events.call("events.append", &json!({ "rows": [["a", 1, "start", 5], ["a", 2, "finish", 6]] }), b"{\"type\":\"start\"}\n{\"type\":\"finish\"}".to_vec()).unwrap();
    assert_eq!(answer.value["inserted"], 2);
    assert!(started.elapsed() < Duration::from_secs(5));
    // Answered means committed: another connection sees it, and so would a process that opens the file after a crash.
    let other = rusqlite::Connection::open(&path).unwrap();
    let n: i64 = other.query_row("SELECT COUNT(*) FROM run_events", [], |r| r.get(0)).unwrap();
    assert_eq!(n, 2);
    let replay = events.call("events.replay", &json!({ "runId": "a", "afterSeq": 1, "limit": 500 }), vec![]).unwrap();
    assert_eq!(replay.value, json!({ "seqs": [2], "types": ["finish"], "more": false }));
    assert_eq!(replay.body, b"{\"type\":\"finish\"}");
    assert_eq!(events.call("events.append", &json!({ "rows": [["a", 3, "x", 1]] }), b"{}\n{}".to_vec()).unwrap_err().code(), "EVENTS_REQUEST");
    assert!(events.call("events.append", &json!({ "rows": 4 }), vec![]).is_err());
    assert_eq!(events.call("events.check", &json!({}), vec![]).unwrap().value["problems"], Value::Array(vec![]));
    events.shutdown();
    assert_eq!(events.call("events.flush", &json!({}), vec![]).unwrap_err().code(), "EVENTS_CLOSED");
}

#[test]
fn many_senders_share_commits() {
    let dir = tempfile::tempdir().unwrap();
    let events = Events::default();
    events.call("events.open", &json!({ "path": dir.path().join("events.db") }), vec![]).unwrap();
    std::thread::scope(|scope| {
        for t in 0..8 {
            let events = &events;
            scope.spawn(move || {
                for seq in 1..=20 {
                    events.call("events.append", &json!({ "rows": [[format!("r{t}"), seq, "t", seq]] }), b"{}".to_vec()).unwrap();
                }
            });
        }
    });
    let heads = events.call("events.heads", &json!({ "before": i64::MAX, "after": null, "limit": 100 }), vec![]).unwrap();
    assert_eq!(heads.value["heads"].as_array().unwrap().len(), 8);
}

#[test]
fn a_long_interval_is_cut_short_by_flush() {
    let dir = tempfile::tempdir().unwrap();
    let store = open(&dir.path().join("events.db"));
    let service = EventsService::start(store, Duration::from_secs(60)).unwrap();
    service.run(|store| store.append(&[event("a", 1, "t", "{}")]).map(|_| ())).unwrap();
    assert!(service.run(|store| Ok(store.in_transaction())).unwrap());
    service.flush().unwrap();
    assert!(!service.run(|store| Ok(store.in_transaction())).unwrap());
}

#[test]
fn a_damaged_file_is_set_aside() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.db");
    std::fs::write(&path, vec![7u8; 8192]).unwrap();
    let opened = EventStore::open(&path).unwrap();
    let aside = opened.set_aside.unwrap();
    assert_eq!(std::fs::read(aside).unwrap(), vec![7u8; 8192]);
}

#[test]
fn close_lets_go_of_the_file_and_open_takes_it_again() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("events.db");
    let events = Events::default();
    events.call("events.open", &json!({ "path": path }), vec![]).unwrap();
    events.call("events.append", &json!({ "rows": [["a", 1, "t", 1]] }), b"{}".to_vec()).unwrap();
    events.call("events.close", &json!({}), vec![]).unwrap();
    events.call("events.close", &json!({}), vec![]).unwrap();
    assert_eq!(events.call("events.flush", &json!({}), vec![]).unwrap_err().code(), "EVENTS_NOT_OPEN");
    // closed for good: SQLite removes its log with the last connection
    assert!(!dir.path().join("events.db-wal").exists());
    let id = |path: &std::path::Path| -> String {
        rusqlite::Connection::open(path).unwrap().query_row("SELECT value FROM meta WHERE key = 'file'", [], |r| r.get(0)).unwrap()
    };
    let first = id(&path);
    std::fs::remove_file(&path).unwrap();
    events.call("events.open", &json!({ "path": path }), vec![]).unwrap();
    assert_ne!(first, id(&path));
}
