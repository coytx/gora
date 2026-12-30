//! Timing on the real project (/data/sample-design); the same operations as tests/bench.ts.
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::render::{DocRef, Library};
use gora_codegen::*;
use std::path::Path;
use std::time::Instant;

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for e in std::fs::read_dir(from)? {
        let e = e?;
        let target = to.join(e.file_name());
        if e.file_type()?.is_dir() {
            copy_dir(&e.path(), &target)?;
        } else {
            std::fs::copy(e.path(), target)?;
        }
    }
    Ok(())
}

fn time<T>(name: &str, mut f: impl FnMut() -> T) {
    drop(f());
    let mut ms: Vec<f64> = (0..5)
        .map(|_| {
            let at = Instant::now();
            let out = f();
            let ms = at.elapsed().as_secs_f64() * 1000.0;
            drop(out);
            ms
        })
        .collect();
    ms.sort_by(f64::total_cmp);
    println!("{name} {:.1} ms", ms[2]);
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = std::env::temp_dir().join("codegen-bench");
    let _ = std::fs::remove_dir_all(&root);
    copy_dir(Path::new("/data/sample-design/canvas"), &root.join(".gora/design/canvas"))?;
    let store = CanvasStore::new();
    for f in &store.read_canvas(&root)?.files {
        let path = root.join(".gora/design").join(&f.path);
        let text = std::fs::read_to_string(&path)?;
        let (head, rest) = text.split_once('\n').unwrap_or((&text, ""));
        let mut head: serde_json::Value = serde_json::from_str(head)?;
        head["status"] = "approved".into();
        std::fs::write(&path, format!("{head}\n{rest}"))?;
    }
    let loaded = store.read_canvas(&root)?;
    let doc = &loaded.doc;
    let urls = store.media_of_boards(&root, &doc.boards)?;
    let media = |src: &str| {
        use base64::Engine;
        let (kind, data) = urls.get(src)?.strip_prefix("data:image/")?.split_once(";base64,")?;
        Some(MediaFile { bytes: base64::engine::general_purpose::STANDARD.decode(data).ok()?, ext: kind.into() })
    };
    let media: &MediaSource<'_> = &media;
    let fonts = project_fonts(&root);
    let screens: Vec<String> = doc.boards.iter().filter_map(|b| b.header.screen.clone()).collect::<indexmap::IndexSet<_>>().into_iter().collect();
    let all = CodegenOptions { include_free: true, media: Some(media), fonts: Some(&fonts), ..CodegenOptions::default() };
    let result = generate(doc, &all)?;
    println!("files {} bytes {}", result.files.len(), result.files.iter().map(|f| f.content.bytes().len()).sum::<usize>());
    time("generate_all", || generate(doc, &all));
    time("generate_screens", || generate(doc, &CodegenOptions { only: &screens, media: Some(media), fonts: Some(&fonts), ..CodegenOptions::default() }));
    let one = ["screen:web/home".to_string()];
    time("generate_one", || generate(doc, &CodegenOptions { only: &one, media: Some(media), fonts: Some(&fonts), ..CodegenOptions::default() }));
    time("outline_all", || {
        let library = Library::new(&doc.boards);
        doc.boards.iter().map(|b| outline_of(b, DocRef::from(doc), 60, Some(&library))).collect::<Vec<_>>()
    });
    time("project_fonts", || project_fonts(&root));
    time("facts", || codegen_facts_for(&store, &root, &screens, &FactsOptions::default()));
    let out = std::env::temp_dir().join("codegen-bench-out");
    let _ = std::fs::remove_dir_all(&out);
    write_generated(&out, &result, false)?;
    time("write_again", || write_generated(&out, &result, false));
    println!("screens {} boards {}", screens.len(), doc.boards.len());
    Ok(())
}
