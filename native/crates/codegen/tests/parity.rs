//! Compares with what the TypeScript wrote (`tests/golden.ts`, in /golden/codegen). Skipped when the golden files are absent.
use gora_canvas::format::{parse_board, parse_variables};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::render::{DocRef, Library};
use gora_canvas::{CanvasDocument, CanvasIndex};
use gora_codegen::*;
use serde_json::{Map, Value};
use std::collections::{BTreeMap, HashMap};
use std::io::BufRead;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const GOLDEN: &str = "/golden/codegen/cases.jsonl";
const CANVAS: &str = "/data/sample-design/canvas";

fn text<'v>(v: &'v Value, k: &str) -> &'v str {
    v[k].as_str().unwrap_or_default()
}

fn list<'v>(v: &'v Value, k: &str) -> &'v [Value] {
    v[k].as_array().map_or(&[], Vec::as_slice)
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap().flatten() {
        let target = to.join(e.file_name());
        if e.file_type().unwrap().is_dir() {
            copy_dir(&e.path(), &target);
        } else {
            std::fs::copy(e.path(), target).unwrap();
        }
    }
}

fn scratch(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("codegen-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn document(case: &Value) -> CanvasDocument {
    let boards = list(case, "boards").iter().map(|t| Arc::new(parse_board(t.as_str().unwrap()).board.expect("a golden board parses"))).collect();
    CanvasDocument { index: CanvasIndex::default(), boards, variables: parse_variables(case["variables"].as_str()), components: Map::new(), styles: Map::new() }
}

fn media(src: &str) -> Option<MediaFile> {
    if src.contains("missing") || src.starts_with("fig:") {
        return None;
    }
    let mut bytes = src.as_bytes().to_vec();
    bytes.extend((0..=255u8).collect::<Vec<_>>());
    Some(MediaFile { bytes, ext: "png".into() })
}

fn route_custom(key: &str) -> Option<String> {
    match gora_canvas::render::units::len(key) % 3 {
        0 => None,
        1 => Some(String::new()),
        _ => Some(format!("/x/{key}")),
    }
}

fn synth_fonts() -> ProjectFonts {
    ProjectFonts {
        families: vec!["Inter".into(), "Brand \"X\"".into(), "Manrope".into()],
        css: "@font-face{font-family:'Inter';font-weight:400;src:url(data:font/woff2;base64,AAAA) format('woff2');}@font-face{font-family:'Inter';font-weight:700;src:url(data:font/woff2;base64,AAAA) format('woff2');}@font-face{font-family:'Manrope';src:url(data:font/woff2;base64,SGVsbG8gd29ybGQ) format('woff2');unicode-range:U+0400-04FF;}@font-face{font-family:'Unused';src:url(data:font/woff2;base64,QQ==) format('woff2');}".into(),
    }
}

fn run(doc: &CanvasDocument, wire: &Value, fonts: &ProjectFonts) -> Result<GenerateResult, CodegenError> {
    let strings = |k: &str| -> Vec<String> { list(wire, k).iter().filter_map(|v| v.as_str().map(str::to_string)).collect() };
    let planned = strings("plannedEndpoints");
    let only = strings("only");
    let media: &MediaSource<'_> = &media;
    let route: &RouteOf<'_> = &route_custom;
    let options = CodegenOptions {
        target: if wire["target"] == "vite" { Target::Vite } else { Target::Next },
        node_ids: wire["nodeIds"] == true,
        theme: (wire["theme"] == "dark").then_some(gora_canvas::tokens::CanvasTheme::Dark),
        media: (wire["media"] == true).then_some(media),
        fonts: (wire["fonts"] == true).then_some(fonts),
        route_of: (wire["routeOf"] == true).then_some(route),
        planned_endpoints: &planned,
        only: &only,
        include_free: wire["includeFree"] == true,
        merge_responsive: wire["merge"] == true,
    };
    generate(doc, &options)
}

#[derive(Default)]
struct Tally {
    compared: BTreeMap<&'static str, usize>,
    differ: BTreeMap<&'static str, usize>,
    shown: usize,
}

impl Tally {
    fn check(&mut self, kind: &'static str, label: &str, ours: &str, theirs: &str) {
        *self.compared.entry(kind).or_default() += 1;
        if ours == theirs {
            return;
        }
        *self.differ.entry(kind).or_default() += 1;
        if self.shown < 12 {
            self.shown += 1;
            let at = ours.bytes().zip(theirs.bytes()).position(|(a, b)| a != b).unwrap_or(ours.len().min(theirs.len()));
            let around = |s: &str| String::from_utf8_lossy(&s.as_bytes()[at.saturating_sub(150)..(at + 150).min(s.len())]).into_owned();
            eprintln!("DIFF {kind} {label} at byte {at}\n  rust: {:?}\n  ts:   {:?}", around(ours), around(theirs));
        }
    }
}

fn compare_generation(tally: &mut Tally, label: &str, result: &GenerateResult, case: &Value) {
    tally.check("manifest", label, &result.manifest.to_json(), text(case, "manifest"));
    let theirs = list(case, "files");
    let names = |it: &mut dyn Iterator<Item = String>| it.collect::<Vec<_>>().join("\n");
    tally.check(
        "file list",
        label,
        &names(&mut result.files.iter().map(|f| format!("{} {} {} {}", f.path, f.kind.as_str(), f.owner.as_str(), f.screen.as_deref().unwrap_or("-")))),
        &names(&mut theirs.iter().map(|f| format!("{} {} {} {}", text(f, "path"), text(f, "kind"), text(f, "owner"), f["screen"].as_str().unwrap_or("-")))),
    );
    for (ours, theirs) in result.files.iter().zip(theirs) {
        let name = format!("{label} {}", ours.path);
        match (theirs["content"].as_str(), &ours.content) {
            // a half surrogate that JSON carried here is U+FFFD in the file Node writes
            (Some(expected), Content::Text(s)) => tally.check("file text", &name, s, &gora_canvas::render::units::settle(expected.to_string())),
            _ => {
                let digest = match &ours.content {
                    Content::Text(s) => sha256_hex(s),
                    Content::Bytes(b) => {
                        use sha2::Digest;
                        sha2::Sha256::digest(b).iter().map(|b| format!("{b:02x}")).collect()
                    }
                };
                tally.check("file hash", &name, &digest, text(theirs, "sha"));
            }
        }
    }
}

fn pairs(v: &Value) -> Vec<(&str, &str)> {
    v.as_array().unwrap().iter().map(|p| (p[0].as_str().unwrap(), p[1].as_str().unwrap())).collect()
}

#[test]
fn same_as_typescript() {
    let Ok(file) = std::fs::File::open(GOLDEN) else {
        eprintln!("skipped: {GOLDEN} is not there");
        return;
    };
    let mut tally = Tally::default();
    let mut docs: HashMap<String, CanvasDocument> = HashMap::new();
    let sample = scratch("sample");
    copy_dir(Path::new(CANVAS), &sample.join(".gora/design/canvas"));
    let sample_fonts = project_fonts(&sample);
    let synth = synth_fonts();
    for line in std::io::BufReader::new(file).lines() {
        let case: Value = gora_canvas::json::parse(&line.unwrap()).expect("golden JSON");
        let kind = text(&case, "k").to_string();
        match kind.as_str() {
            "doc" => {
                docs.insert(text(&case, "name").to_string(), document(&case));
            }
            "fonts" => {
                tally.check("project fonts", "families", &sample_fonts.families.join("|"), &list(&case, "families").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("|"));
                tally.check("project fonts", "css", &sha256_hex(&sample_fonts.css), text(&case, "sha"));
            }
            "gen" => {
                let label = format!("{} set {}", text(&case, "doc"), case["set"]);
                let fonts = if case["fonts"] == "sample" { &sample_fonts } else { &synth };
                match run(&docs[text(&case, "doc")], &case["options"], fonts) {
                    Ok(result) if case["error"].is_null() => compare_generation(&mut tally, &label, &result, &case),
                    Ok(_) => tally.check("error", &label, "no error", text(&case, "error")),
                    Err(e) => tally.check("error", &label, &e.to_string(), if case["error"].is_null() { "no error" } else { "" }),
                }
            }
            "screen" => {
                let only = [text(&case, "key").to_string()];
                let media: &MediaSource<'_> = &media;
                let result = generate(&docs[text(&case, "doc")], &CodegenOptions { only: &only, include_free: true, media: Some(media), ..CodegenOptions::default() }).expect("one screen");
                tally.check("one screen", &only[0], &result.manifest.to_json(), text(&case, "manifest"));
            }
            "outline" => {
                let doc = &docs[text(&case, "doc")];
                let board = &doc.boards[case["board"].as_u64().unwrap() as usize];
                let library = Library::new(&doc.boards);
                let out = outline_of(board, DocRef::from(doc), case["max"].as_u64().unwrap() as usize, Some(&library)).unwrap();
                // the golden text went through JSON, where a half surrogate stays one; the text that leaves the process has U+FFFD
                let expected = gora_canvas::render::units::settle(text(&case, "out").to_string());
                tally.check("outline", text(&case, "doc"), &out, &expected);
            }
            "css" => {
                let hints = TokenHints { bg: case["hints"]["bg"].as_str(), text: case["hints"]["text"].as_str() };
                let style = pairs(&case["style"]);
                tally.check("css", &case["style"].to_string(), &classes_of(style.iter().copied(), hints, |_| false), text(&case, "out"));
            }
            "endpoint" => {
                let out = parse_endpoint(text(&case, "bind")).map(|e| vec![e.method.clone(), e.path.clone(), e.reference.clone(), resource_of(&e), hook_name_of(&e), action_name_of(&e)]);
                let expected = case["out"].as_array().map(|a| a.iter().map(|v| v.as_str().unwrap().to_string()).collect::<Vec<_>>());
                tally.check("endpoint", text(&case, "bind"), &format!("{out:?}"), &format!("{expected:?}"));
            }
            "names" => {
                let s = text(&case, "s");
                let ours = [pascal(s, "Item"), camel(s, "value"), kebab(s), token_slug(s)];
                for (i, (a, b)) in ours.iter().zip(list(&case, "out")).enumerate() {
                    tally.check("names", &format!("{i} {s:?}"), a, b.as_str().unwrap());
                }
            }
            "write" => {
                let doc = &docs[text(&case, "doc")];
                let generated = generate(doc, &CodegenOptions::default()).unwrap();
                let mut changed = doc.clone();
                for board in &mut changed.boards {
                    for n in &mut Arc::make_mut(board).nodes {
                        if let Some(c) = n.characters.as_mut().filter(|_| n.node_type == gora_canvas::NodeType::Text) {
                            c.push('!');
                        }
                    }
                }
                let changed = generate(&changed, &CodegenOptions::default()).unwrap();
                let dir = scratch("write");
                std::fs::create_dir_all(dir.join("src/components")).unwrap();
                std::fs::write(dir.join("src/components/Button.tsx"), "// the project own\n").unwrap();
                let mut steps = vec![write_generated(&dir, &generated, false).unwrap()];
                std::fs::write(dir.join("src/screens/web/orders-list/Screen.tsx"), "// mine\n").unwrap();
                std::fs::write(dir.join("src/lib/cx.ts"), "// hand edited\n").unwrap();
                steps.push(write_generated(&dir, &generated, false).unwrap());
                steps.push(write_generated(&dir, &changed, false).unwrap());
                steps.push(write_generated(&dir, &generated, true).unwrap());
                for (i, (ours, theirs)) in steps.iter().zip(list(&case, "steps")).enumerate() {
                    let ours = format!("{:?}|{:?}|{:?}", ours.written, ours.kept, ours.conflicts);
                    let their = |k: &str| list(theirs, k).iter().map(|v| v.as_str().unwrap().to_string()).collect::<Vec<_>>();
                    tally.check("write", &format!("{} step {i}", text(&case, "doc")), &ours, &format!("{:?}|{:?}|{:?}", their("written"), their("kept"), their("conflicts")));
                }
                let _ = std::fs::remove_dir_all(dir);
            }
            "facts" => {
                for f in list(&case, "approve") {
                    let path = sample.join(".gora/design").join(text(f, "path"));
                    let old = std::fs::read_to_string(&path).unwrap();
                    let rest = old.split_once('\n').map_or("", |x| x.1);
                    std::fs::write(&path, format!("{}\n{rest}", text(f, "text"))).unwrap();
                }
                let screens: Vec<String> = list(&case, "screens").iter().map(|v| v.as_str().unwrap().to_string()).collect();
                let run = codegen_facts_for(&CanvasStore::new(), &sample, &screens, &FactsOptions::default()).unwrap();
                let expected = list(&case, "facts");
                tally.check("facts", "keys", &run.facts.keys().cloned().collect::<Vec<_>>().join("|"), &expected.iter().map(|e| e[0].as_str().unwrap()).collect::<Vec<_>>().join("|"));
                for e in expected {
                    let (key, t) = (e[0].as_str().unwrap(), &e[1]);
                    let Some(f) = run.facts.get(key) else { continue };
                    tally.check("facts", key, &f.text, text(t, "text"));
                    tally.check("facts", key, &format!("{} {} {} {}", f.hash, f.view_path, f.container_path, f.bindings.join("|")), &format!("{} {} {} {}", text(t, "hash"), text(t, "viewPath"), text(t, "containerPath"), list(t, "bindings").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("|")));
                }
                let mockups = run.mockups.iter().map(|(k, v)| format!("{k}={}", v.as_str())).collect::<Vec<_>>().join("|");
                let theirs = list(&case, "mockups").iter().map(|e| format!("{}={}", e[0].as_str().unwrap(), e[1].as_str().unwrap())).collect::<Vec<_>>().join("|");
                tally.check("facts", "mockups", &mockups, &theirs);
                tally.check("facts", "warnings", &run.warnings.join("\n"), &list(&case, "warnings").iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"));
            }
            "gate" => {
                let dir = scratch("gate");
                std::fs::create_dir_all(dir.join(".gora/design/codegen")).unwrap();
                std::fs::write(dir.join(MANIFEST_PATH), text(&case, "manifest")).unwrap();
                std::fs::write(dir.join(ACCEPTANCE_PATH), text(&case, "report")).unwrap();
                let claimed: Vec<String> = list(&case, "claimed").iter().map(|v| v.as_str().unwrap().to_string()).collect();
                let ours: Vec<String> = codegen_acceptance_findings(&dir, &claimed).unwrap().iter().map(|f| format!("{}|{}|{}|{}|{}", f.rule, f.severity, f.location, f.message, f.fix)).collect();
                let theirs: Vec<String> = list(&case, "out").iter().map(|f| format!("{}|{}|{}|{}|{}", text(f, "rule"), text(f, "severity"), text(f, "where"), text(f, "message"), text(f, "fix"))).collect();
                tally.check("gate", "findings", &ours.join("\n"), &theirs.join("\n"));
                let _ = std::fs::remove_dir_all(dir);
            }
            other => panic!("unknown golden case {other}"),
        }
    }
    let _ = std::fs::remove_dir_all(sample);
    eprintln!("compared: {:?}", tally.compared);
    eprintln!("differ:   {:?}", tally.differ);
    assert!(tally.differ.is_empty(), "differences from the TypeScript");
}
