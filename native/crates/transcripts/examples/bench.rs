//! Times the store on the transcripts `ts/bench.ts` wrote (it times the TypeScript on the same ones).

use gora_transcripts::{PageRequest, SliceRequest, SliceField, Store, Target};
use std::time::Instant;

fn median(label: &str, mut run: impl FnMut()) {
    run();
    let mut times: Vec<f64> = (0..5)
        .map(|_| {
            let start = Instant::now();
            run();
            start.elapsed().as_secs_f64() * 1000.0
        })
        .collect();
    times.sort_by(f64::total_cmp);
    println!("{label}: {:.3} ms (min {:.3}, max {:.3})", times[2], times[0], times[4]);
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    for name in ["mid", "huge", "giant-output"] {
        let json = std::fs::read(format!("/golden/transcripts/bench/{name}.json"))?;
        let dir = tempfile::tempdir()?;
        let mut store = Store::open(&dir.path().join("transcripts.db"))?;
        let start = Instant::now();
        let report = store.import("s", 1, &json)?;
        println!("== {name}: {} bytes, {} messages, identical {}", report.bytes, report.count, report.identical);
        println!("import with verification (once): {:.1} ms", start.elapsed().as_secs_f64() * 1000.0);
        let size: u64 = std::fs::read_dir(dir.path())?.filter_map(|e| e.ok()?.metadata().ok()).map(|m| m.len()).sum();
        println!("files on disk after import: {size} bytes");
        let page = |compact, max_bytes| PageRequest { before: None, limit: 40, compact, max_bytes };
        median("page compact newest", || drop(store.page("s", page(true, None)).unwrap()));
        median("page compact older", || drop(store.page("s", PageRequest { before: Some(report.count / 2), ..page(true, None) }).unwrap()));
        median("page whole 512 KiB", || drop(store.page("s", page(false, Some(524_288))).unwrap()));
        median("head", || { std::hint::black_box(store.head("s").unwrap()); });
        median("export", || drop(store.export("s").unwrap()));
        median("file stats", || { std::hint::black_box(store.file_stats("s").unwrap()); });
        median("pending plan", || { std::hint::black_box(store.pending_plan_key("s").unwrap()); });
        median("chat stats", || { std::hint::black_box(store.chat_stats(&["s"]).unwrap()); });
        median("tail 3", || drop(store.tail("s", 3, false).unwrap()));
        let at = report.count - 1;
        median("tool part capped", || drop(store.part("s", at, 1).unwrap()));
        let slice = SliceRequest { message_index: at, part_index: Some(1), field: Some(SliceField::Output), offset: Some(1000), length: Some(65_536) };
        median("output slice", || drop(store.slice("s", slice).unwrap()));
        let mut next = 0;
        median("append one message", || {
            next += 1;
            let message = format!(r#"[{{"id":"new-{next}","role":"user","parts":[{{"type":"text","text":"one more"}}]}}]"#);
            store.append("s", &message, 1_766_000_000_000).unwrap();
        });
        median("replace one message", || {
            store.replace_message("s", None, Target::Id("new-1"), r#"{"id":"new-1","role":"user","parts":[]}"#).unwrap();
        });
        let mut whole = String::from_utf8(store.export("s")?.ok_or("gone")?)?;
        median("replace whole, one message changed", || {
            next += 1;
            let revision = store.head("s").unwrap().unwrap().revision;
            let at = whole.rfind("one more").unwrap();
            whole.replace_range(at..at + 8, if next % 2 == 0 { "two more" } else { "one more" });
            store.replace("s", revision, &whole).unwrap();
            // Put the text back so the next run finds it.
            if next % 2 == 0 {
                let at = whole.rfind("two more").unwrap();
                whole.replace_range(at..at + 8, "one more");
            }
        });
        drop(store);
        println!("database file after close: {} bytes", std::fs::metadata(dir.path().join("transcripts.db"))?.len());
    }
    Ok(())
}
