//! Every builder against what the TypeScript gave for the same input: fixtures, seeded random inputs and a real
//! project, dumped into /golden/canvas-ui. Skipped when the dump is not there.
use std::collections::BTreeMap;
use std::io::BufRead;

use gora_graph::{Collation, api, fdlibm};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
struct Case {
    op: String,
    name: String,
    input: String,
    /// None: the TypeScript threw.
    output: Option<String>,
}

fn run(case: &Case) -> Result<String, String> {
    match case.op.as_str() {
        "collate" => {
            let input: Value = serde_json::from_str(&case.input).map_err(|e| e.to_string())?;
            let collation = Collation::new(input["locale"].as_str()).map_err(|e| e.to_string())?;
            let mut words: Vec<&str> = input["words"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            words.sort_by(|a, b| collation.compare(a, b));
            Ok(gora_jsval::stringify(&json!(words)))
        }
        op => api::call(op, &case.input).map_err(|e| e.to_string()),
    }
}

/// `Math.log` must match to the bit. `Math.pow` of V8 is not fdlibm's: it may be one step away, which only shows where
/// a grid height lands on exactly one half.
fn math(case: &Case) {
    let input: Value = serde_json::from_str(&case.input).expect("math input parses");
    let want: Vec<(f64, f64)> = serde_json::from_str(case.output.as_deref().expect("math output")).expect("math output parses");
    let (mut pow_off, mut pow_far, mut log_off) = (0, 0, 0);
    for (x, (pow, log)) in input["xs"].as_array().into_iter().flatten().zip(&want) {
        let (a, b) = (x[0].as_f64().unwrap_or(f64::NAN), x[1].as_f64().unwrap_or(f64::NAN));
        let steps = libm::pow(a, b).to_bits().abs_diff(pow.to_bits());
        pow_off += usize::from(steps > 0);
        pow_far += usize::from(steps > 16);
        log_off += usize::from(fdlibm::log(a) != *log);
    }
    eprintln!("math: of {} inputs log differs in {log_off}, pow is not bit-equal in {pow_off} ({pow_far} by more than 16 steps)", want.len());
    assert_eq!((log_off, pow_far), (0, 0));
}

fn excerpt(s: &str, at: usize) -> String {
    let from = s.char_indices().map(|(i, _)| i).take_while(|&i| i <= at.saturating_sub(80)).last().unwrap_or(0);
    s[from..].chars().take(200).collect()
}

#[test]
fn same_as_typescript() {
    let Ok(dir) = std::fs::read_dir("/golden/canvas-ui") else {
        eprintln!("skipped: /golden/canvas-ui is not there");
        return;
    };
    let mut files: Vec<_> = dir
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().is_some_and(|e| e == "jsonl") && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with("cases-")))
        .collect();
    files.sort();
    let mut counts: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    let mut shown = 0;
    let mut known = 0;
    for path in files {
        let file = std::fs::File::open(&path).expect("golden file opens");
        for line in std::io::BufReader::new(file).lines() {
            let case: Case = serde_json::from_str(&line.expect("golden line reads")).expect("golden line parses");
            if case.op == "math" {
                math(&case);
                continue;
            }
            let got = run(&case);
            let same = match (&got, &case.output) {
                (Ok(a), Some(b)) => a == b,
                (Err(_), None) => true,
                _ => false,
            };
            // the one known difference: `slice` can cut a character pair in half, which Rust text cannot hold
            let halved = !same
                && matches!((&got, &case.output), (Ok(a), Some(b)) if *a == b.replace("\\ud83d", "\u{fffd}"));
            known += usize::from(halved);
            let same = same || halved;
            let entry = counts.entry(case.op.clone()).or_default();
            entry.0 += 1;
            if same {
                continue;
            }
            entry.1 += 1;
            if entry.1 <= 2 && shown < 24 {
                shown += 1;
                let want = case.output.as_deref().unwrap_or("<threw>");
                let have = got.unwrap_or_else(|e| format!("<error: {e}>"));
                let at = want.bytes().zip(have.bytes()).take_while(|(a, b)| a == b).count();
                eprintln!("DIFF {} {} at byte {at}\n  ts:   {}\n  rust: {}\n  input: {}", case.op, case.name, excerpt(want, at), excerpt(&have, at), excerpt(&case.input, 0));
            }
        }
    }
    let total: usize = counts.values().map(|c| c.0).sum();
    let differ: usize = counts.values().map(|c| c.1).sum();
    for (op, (n, d)) in &counts {
        eprintln!("{op}: {n} compared, {d} differ");
    }
    eprintln!("total: {total} compared, {differ} differ, {known} differ only in half a character pair (U+FFFD)");
    assert!(total > 0, "no golden cases");
    assert_eq!(differ, 0);
}
