//! The behaviour the TypeScript tests pin down: appends and CAS (`transcript-writes.test.ts`), pages
//! (`transcript-slice.test.ts`, `transcript-compact.test.ts`), and hostile input.

use gora_transcripts::json::{Node, parse};
use gora_transcripts::{Error, Import, PageRequest, Store, Target};

fn message(id: &str, role: &str, text: &str) -> String {
    format!(r#"{{"id":"{id}","role":"{role}","parts":[{{"type":"text","text":"{text}"}}],"metadata":{{"createdAt":1}}}}"#)
}

fn array(messages: &[String]) -> String {
    format!("[{}]", messages.join(","))
}

fn text(store: &Store, id: &str) -> String {
    String::from_utf8(store.export(id).unwrap().unwrap()).unwrap()
}

fn ids(json: &[u8]) -> Vec<String> {
    let page = parse(std::str::from_utf8(json).unwrap()).unwrap();
    let list = page.get("messages").unwrap().as_arr().unwrap();
    list.iter().map(|m| m.get("id").unwrap().as_str().unwrap().raw().to_owned()).collect()
}

#[test]
fn appends_are_idempotent_by_id_and_replace_is_checked() {
    let mut store = Store::open_in_memory().unwrap();
    assert!(matches!(store.append("s", "[]", 1), Err(Error::NotFound(_))));
    store.create("s", "[]").unwrap();
    let first = store.append("s", &array(&[message("a", "user", "one")]), 5).unwrap();
    assert_eq!((first.revision, first.appended, first.count), (1, 1, 1));
    // A second writer's message is kept, the known one is not doubled.
    let both = array(&[message("a", "user", "changed"), message("b", "assistant", "two"), message("b", "assistant", "two")]);
    let second = store.append("s", &both, 5).unwrap();
    assert_eq!((second.revision, second.appended, second.count), (2, 1, 2));
    assert_eq!(text(&store, "s"), array(&[message("a", "user", "one"), message("b", "assistant", "two")]));
    assert_eq!(second.bytes, text(&store, "s").len());
    assert_eq!(store.head("s").unwrap().unwrap().bytes, second.bytes);
    let stale = store.replace("s", 1, "[]");
    assert_eq!(stale.unwrap_err().to_string(), "Sub-chat message revision conflict for s: expected 1, actual 2");
    assert_eq!(store.head("s").unwrap().unwrap().count, 2);
    assert_eq!(store.replace("s", 2, "[]").unwrap(), 3);
    assert_eq!(text(&store, "s"), "[]");
    assert!(matches!(store.replace("s", 3, "{}"), Err(Error::Invalid(_))));
    assert!(matches!(store.create("s", "[]"), Err(Error::Exists(_))));
    assert!(store.delete("s").unwrap());
    assert!(!store.delete("s").unwrap());
    assert_eq!(store.head("s").unwrap(), None);
}

#[test]
fn an_unreadable_old_value_is_never_overwritten() {
    let mut store = Store::open_in_memory().unwrap();
    let report = store.import("s", 7, b"[broken \xff").unwrap();
    assert!(!report.readable);
    let message = array(&[message("a", "user", "x")]);
    assert!(matches!(store.append("s", &message, 1), Err(Error::Unreadable(_))));
    assert!(matches!(store.replace("s", 7, &message), Err(Error::Unreadable(_))));
    assert_eq!(store.export("s").unwrap().unwrap(), b"[broken \xff");
    assert_eq!(store.file_stats("s").unwrap(), None);
    let page = store.page("s", PageRequest { before: None, limit: 40, compact: true, max_bytes: None }).unwrap().unwrap();
    assert_eq!(page, br#"{"messages":[],"start":0,"total":0,"hasMore":false,"nextBefore":0,"revision":7}"#);
}

#[test]
fn one_message_is_replaced_and_rows_follow_a_replace() {
    let mut store = Store::open_in_memory().unwrap();
    let all = [message("a", "user", "1"), message("b", "assistant", "2"), message("c", "user", "3")];
    store.create("s", &array(&all)).unwrap();
    let new = message("b", "assistant", "new");
    assert!(matches!(store.replace_message("s", Some(9), Target::Id("b"), &new), Err(Error::Conflict { .. })));
    assert!(matches!(store.replace_message("s", None, Target::Id("z"), &new), Err(Error::MessageNotFound)));
    assert_eq!(store.replace_message("s", Some(0), Target::Id("b"), &new).unwrap(), 1);
    assert_eq!(store.message("s", 1).unwrap().unwrap(), new);
    let moved = [all[2].clone(), message("d", "user", "4"), all[0].clone()];
    store.replace("s", 1, &array(&moved)).unwrap();
    assert_eq!(text(&store, "s"), array(&moved));
}

#[test]
fn walking_next_before_visits_every_message_once_within_the_budget() {
    let mut store = Store::open_in_memory().unwrap();
    let all: Vec<String> = (0..60).map(|i| message(&format!("m{i}"), "user", &"w".repeat(100 + i * 997 % 9000))).collect();
    store.create("s", &array(&all)).unwrap();
    for compact in [true, false] {
        let (mut seen, mut before) = (Vec::new(), None);
        loop {
            let page = store.page("s", PageRequest { before, limit: 40, compact, max_bytes: Some(20_000) }).unwrap().unwrap();
            assert!(page.len() <= 20_000);
            let mut got = ids(&page);
            got.extend(seen);
            seen = got;
            let node = parse(std::str::from_utf8(&page).unwrap()).unwrap();
            if node.get("hasMore") != Some(&Node::Bool(true)) {
                break;
            }
            before = Some(node.get("nextBefore").unwrap().as_f64().unwrap() as usize);
        }
        assert_eq!(seen, (0..60).map(|i| format!("m{i}")).collect::<Vec<_>>());
    }
}

#[test]
fn a_chat_imported_in_pieces_shows_only_when_it_is_whole() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcripts.db");
    let mut store = Store::open(&path).unwrap();
    let all: Vec<String> = (0..5).map(|i| message(&format!("m{i}"), "assistant", &"w".repeat(700_000))).collect();
    let old = array(&all);
    let nothing = |store: &Store| {
        assert_eq!(store.head("s").unwrap(), None);
        assert_eq!(store.export("s").unwrap(), None);
        assert_eq!(store.message("s", 0).unwrap(), None);
        assert_eq!(store.last_answer_key("s").unwrap(), None);
    };

    let mut import = Import::read(old.as_bytes()).unwrap();
    let mut pieces = 0;
    while let Some(piece) = import.piece() {
        store.stage(&import, piece).unwrap();
        pieces += 1;
        nothing(&Store::open(&path).unwrap());
        // other chats are written in between
        store.create(&format!("other{pieces}"), "[]").unwrap();
    }
    assert!(pieces > 1, "one piece only");
    store.check_staged("s", &import).unwrap();
    assert_eq!(store.publish("s", 4, &import).unwrap(), old.len());
    assert_eq!(text(&store, "s"), old);
    assert!(store.leftovers().unwrap().is_empty());

    // out of sight at once, the rows later
    let hidden = store.hide("s").unwrap().unwrap();
    nothing(&store);
    assert_eq!(store.leftovers().unwrap(), std::slice::from_ref(&hidden));
    assert!(store.sweep(&hidden).unwrap() > 0);
    while store.sweep(&hidden).unwrap() > 0 {}
    assert!(store.leftovers().unwrap().is_empty());
    assert_eq!(store.hide("s").unwrap(), None);

    // a copy that was given up, and one onto a chat that is there
    let mut import = Import::read(old.as_bytes()).unwrap();
    let piece = import.piece().unwrap();
    store.stage(&import, piece).unwrap();
    assert!(matches!(store.publish("s", 1, &import), Err(Error::Verify(_))));
    nothing(&store);
    assert_eq!(store.leftovers().unwrap(), [import.name()]);
    store.create("t", "[]").unwrap();
    assert!(matches!(store.import("t", 1, old.as_bytes()), Err(Error::Exists(_))));
    assert_eq!(text(&store, "t"), "[]");
    assert_eq!(store.leftovers().unwrap(), [import.name()]);
}

#[test]
fn an_empty_old_transcript_is_imported() {
    let mut store = Store::open_in_memory().unwrap();
    let report = store.import("s", 2, b"[]").unwrap();
    assert!(report.readable && report.identical);
    assert_eq!((report.count, report.bytes), (0, 2));
    assert_eq!(text(&store, "s"), "[]");
}

#[test]
fn what_is_written_stays_after_reopening() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("transcripts.db");
    let mut store = Store::open(&path).unwrap();
    store.create("s", &array(&[message("a", "user", "x")])).unwrap();
    let reader = Store::open(&path).unwrap();
    store.append("s", &array(&[message("b", "user", "y")]), 1).unwrap();
    assert_eq!(reader.head("s").unwrap().unwrap().count, 2);
    drop((store, reader));
    assert_eq!(Store::open(&path).unwrap().head("s").unwrap().unwrap().revision, 1);
}

#[test]
fn hostile_input_is_an_error_not_a_panic() {
    let mut store = Store::open_in_memory().unwrap();
    store.create("s", "[]").unwrap();
    let deep = format!("{}{}", "[".repeat(999), "]".repeat(999));
    store.append("s", &deep, 1).unwrap();
    assert!(store.append("s", &"[".repeat(2_000_000), 1).is_err());
    // Messages of any shape.
    let odd = r#"[null,1,"x",[],{},{"parts":5,"role":"assistant"},{"id":{},"role":"user","parts":[null,7]},{"role":"assistant","parts":[null,{"type":"tool-Edit","input":{"file_path":7}}],"metadata":[1]}]"#;
    store.append("s", odd, 1).unwrap();
    for limit in [0, 1, usize::MAX] {
        for compact in [true, false] {
            store.page("s", PageRequest { before: Some(usize::MAX), limit, compact, max_bytes: Some(1) }).unwrap().unwrap();
        }
    }
    for index in [0, 3, usize::MAX] {
        store.part("s", index, usize::MAX).unwrap();
        store.message("s", index).unwrap();
    }
    assert_eq!(store.file_stats("s").unwrap(), None);
    store.document_excerpt("s").unwrap();
    store.chat_stats(&["s", "missing"]).unwrap();
    // Every prefix and some damaged forms of a real message.
    let real = r#"{"id":"a😀","n":-1.5e+3,"t":"\ud800\n\u0041","o":[true,false,null]}"#;
    for end in (0..real.len()).filter(|i| real.is_char_boundary(*i)) {
        assert!(parse(&real[..end]).is_err());
        let _ = parse(&format!("{}{}", &real[end..], &real[..end]));
    }
}
