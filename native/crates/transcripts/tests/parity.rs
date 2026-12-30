//! Compares with what the original TypeScript gave (`ts/golden.ts` writes `/golden/transcripts`).

use gora_transcripts::json::{JsStr, Node, parse};
use gora_transcripts::{PageRequest, SliceField, SliceRequest, Store, Target};
use std::path::Path;

const NOW: i64 = 1_766_000_000_000;

fn number(op: &Node<'_>, key: &str) -> Option<usize> {
    op.get(key).and_then(Node::as_f64).map(|n| n as usize)
}

fn text(op: &Node<'_>, key: &str) -> Option<String> {
    op.get(key).and_then(Node::as_str).map(|s| s.decode().into_owned())
}

fn quoted(value: Option<&str>) -> String {
    value.map_or_else(|| "null".to_owned(), |v| Node::string(v).to_json())
}

fn bytes(value: Option<Vec<u8>>) -> String {
    value.map_or_else(|| "null".to_owned(), |v| String::from_utf8(v).expect("utf-8"))
}

/// Fork ids end in random characters.
fn without_random_ids(json: &str) -> String {
    let mut out = String::new();
    let mut rest = json;
    while let Some(at) = rest.find("\"id\":\"fork-") {
        let start = at + "\"id\":\"".len();
        let end = start + rest[start..].find('"').expect("closing quote");
        let id = &rest[start..end];
        out.push_str(&rest[..start]);
        out.push_str(&id[..id.rfind('-').expect("suffix")]);
        rest = &rest[end..];
    }
    out + rest
}

struct Case {
    store: Store,
    /// What writes start from.
    base: String,
    copies: usize,
}

impl Case {
    /// A fresh transcript at revision 1 for one write.
    fn copy(&mut self) -> String {
        self.copies += 1;
        let id = format!("w{}", self.copies);
        self.store.import(&id, 1, self.base.as_bytes()).expect("import");
        id
    }

    fn run(&mut self, op: &Node<'_>) -> String {
        let name = text(op, "op").expect("op");
        let store = &self.store;
        match name.as_str() {
            "page" => {
                let request = PageRequest {
                    before: number(op, "before"),
                    limit: number(op, "limit").expect("limit"),
                    compact: op.get("compact") == Some(&Node::Bool(true)),
                    max_bytes: number(op, "maxBytes"),
                };
                bytes(store.page("s", request).expect("page"))
            }
            "part" => bytes(store.part("s", number(op, "mi").expect("mi"), number(op, "pi").expect("pi")).expect("part")),
            "slice" => {
                let request = SliceRequest {
                    message_index: number(op, "mi").expect("mi"),
                    part_index: number(op, "pi"),
                    field: text(op, "field").and_then(|f| SliceField::from_name(&f)),
                    offset: number(op, "offset"),
                    length: number(op, "length"),
                };
                bytes(store.slice("s", request).expect("slice"))
            }
            "stats" => store.file_stats("s").expect("stats").map_or_else(
                || "null".to_owned(),
                |s| format!("{{\"additions\":{},\"deletions\":{},\"fileCount\":{},\"hasEdits\":{}}}", s.additions, s.deletions, s.file_count, s.has_edits),
            ),
            "plan" => quoted(store.pending_plan_key("s").expect("plan").as_deref()),
            "answerKey" => quoted(store.last_answer_key("s").expect("key").as_deref()),
            "wake" => store.trailing_wakeup("s").expect("wake").map_or_else(
                || "null".to_owned(),
                |w| format!("{{\"delayMs\":{},\"reason\":{}}}", gora_jsval::number_to_string(w.delay_ms), quoted(Some(&w.reason))),
            ),
            "turnText" => quoted(Some(&store.turn_text("s").expect("turn text"))),
            "agentText" => quoted(Some(&store.last_agent_text("s").expect("agent text"))),
            "lastAnswer" => quoted(store.last_answer_text("s").expect("last answer").as_deref()),
            "userLine" => quoted(store.first_user_line("s").expect("user line").as_deref()),
            "chatStats" => {
                let s = store.chat_stats(&["s"]).expect("chat stats");
                let usage: Vec<String> = s.tool_usage.iter().map(|(n, c)| format!("[{},{c}]", quoted(Some(n)))).collect();
                format!(
                    "[{},{},{},{},[{}],{},{}]",
                    s.message_count,
                    s.user_message_count,
                    s.assistant_message_count,
                    s.tool_calls,
                    usage.join(","),
                    gora_jsval::number_to_string(s.total_input_tokens),
                    gora_jsval::number_to_string(s.total_output_tokens)
                )
            }
            "model" => quoted(store.model_named("s", &text(op, "provider").expect("provider")).expect("model").as_deref()),
            "excerpt" => store.document_excerpt("s").expect("excerpt"),
            "tail" => bytes(store.tail("s", number(op, "count").expect("count"), op.get("inContext") == Some(&Node::Bool(true))).expect("tail")),
            "matching" => (!store.matching(&["s"], &text(op, "needle").expect("needle")).expect("search").is_empty()).to_string(),
            "fork" => {
                let source = self.copy();
                let id = format!("{source}-fork");
                let forked = self.store.fork(&source, &id, &text(op, "messageId").expect("id"), number(op, "index"), NOW).expect("fork");
                let at = quoted(forked.fork_at_sdk_uuid.as_deref());
                format!("[{},{at}]\t{}", forked.count, without_random_ids(&bytes(self.store.export(&id).expect("export"))))
            }
            write => {
                let id = self.copy();
                let messages = text_raw(op, "messages");
                let said = match write {
                    "append" => self.store.append(&id, &messages, NOW).map(|a| a.appended.to_string()),
                    "replace" => self.store.replace(&id, number(op, "expected").expect("expected") as i64, &messages).map(|r| r.to_string()),
                    "interrupted" => self.store.insert_interrupted(&id, text(op, "userId").as_deref(), &text_raw(op, "message"), NOW).map(|b| b.to_string()),
                    "rollback" => self.store.truncate_after(&id, 1, Target::SdkUuid(&text(op, "uuid").expect("uuid"))).map(|r| r.to_string()),
                    other => panic!("unknown operation {other}"),
                };
                let said = said.unwrap_or_else(|error| match error {
                    gora_transcripts::Error::Conflict { .. } => "{\"error\":\"SubChatMessageRevisionConflictError\"}".to_owned(),
                    other => other.to_string(),
                });
                let revision = self.store.head(&id).expect("head").expect("chat").revision;
                format!("[{revision},{said}]\t{}", bytes(self.store.export(&id).expect("export")))
            }
        }
    }
}

/// A string field of the operation that is itself JSON.
fn text_raw(op: &Node<'_>, key: &str) -> String {
    op.get(key).and_then(Node::as_str).map(JsStr::decode).unwrap_or_default().into_owned()
}

#[test]
fn matches_typescript() {
    let dir = Path::new("/golden/transcripts");
    if !dir.is_dir() {
        eprintln!("skipped: no /golden/transcripts (run crates/transcripts/ts/golden.ts)");
        return;
    }
    let mut names: Vec<_> = std::fs::read_dir(dir)
        .expect("golden folder")
        .filter_map(|e| Some(e.ok()?.file_name().to_str()?.strip_suffix(".ops")?.to_owned()))
        .collect();
    names.sort();
    let (mut compared, mut failed) = (0usize, Vec::new());
    for name in &names {
        let json = std::fs::read_to_string(dir.join(format!("{name}.json"))).expect("input");
        let ops = std::fs::read_to_string(dir.join(format!("{name}.ops"))).expect("operations");
        let base = std::fs::read_to_string(dir.join(format!("{name}.base"))).unwrap_or_default();
        let mut case = Case { store: Store::open_in_memory().expect("store"), base, copies: 0 };
        let imported = case.store.import("s", 1, json.as_bytes()).expect("import");
        assert!(imported.readable && imported.identical, "{name}: {imported:?}");
        compared += 1;
        if case.store.export("s").expect("export").as_deref() != Some(json.as_bytes()) {
            failed.push(format!("{name}: export"));
        }
        for (line, entry) in ops.split('\n').filter(|l| !l.is_empty()).enumerate() {
            let (op, expected) = entry.split_once('\t').expect("tab");
            let got = case.run(&parse(op).expect("operation"));
            compared += 1;
            if got != expected {
                let at = got.bytes().zip(expected.bytes()).take_while(|(a, b)| a == b).count();
                let show = |s: &str| String::from_utf8_lossy(&s.as_bytes()[at.saturating_sub(60).min(s.len())..(at + 100).min(s.len())]).into_owned();
                failed.push(format!("{name} #{line} {}: at {at}\n  ts   {}\n  rust {}", op.chars().take(200).collect::<String>(), show(expected), show(&got)));
            }
        }
    }
    let raws = std::fs::read_to_string(dir.join("raws.tsv")).expect("raws");
    for (i, line) in raws.lines().enumerate() {
        let (old, expected) = line.split_once('\t').expect("tab");
        let old = parse(old).expect("string").as_str().expect("string").decode().into_owned();
        let mut store = Store::open_in_memory().expect("store");
        let imported = store.import("s", 3, old.as_bytes()).expect("import");
        let export = bytes(store.export("s").expect("export"));
        compared += 1;
        let good = if expected.is_empty() { !imported.readable && export == old } else { imported.readable && export == expected };
        if !good {
            failed.push(format!("stored value {i}: {export}"));
        }
    }
    let shown: Vec<_> = failed.iter().take(25).cloned().collect();
    eprintln!("{} cases, {compared} comparisons, {} differ", names.len(), failed.len());
    assert!(failed.is_empty(), "{} of {compared} differ\n{}", failed.len(), shown.join("\n"));
}
