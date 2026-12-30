//! The file rules of `__tests__/store.test.ts`, `design-lock.test.ts` and the path part of `shots.test.ts`.
use gora_design::lock::with_design_lock;
use gora_design::schema::limits;
use gora_design::shots::{preview_chat_dir_name, resolve_shot_path};
use gora_design::store::{assert_layout_path, delete_design_file, read_design_model, read_design_model_shared, write_design_file};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("gora-design-files-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        Temp(fs::canonicalize(dir).unwrap())
    }
    fn root(&self) -> &str {
        self.0.to_str().unwrap()
    }
    fn design(&self, rel: &str) -> PathBuf {
        self.0.join(".gora/design").join(rel)
    }
    fn put(&self, rel: &str, text: &str) {
        let path = self.design(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

const BUTTON: &str = "{\n  \"key\": \"component:button\",\n  \"purpose\": \"Primary action\",\n  \"states\": []\n}\n";

fn code<T>(r: Result<T, gora_design::error::DesignError>) -> Option<String> {
    r.err().and_then(|e| e.code)
}

#[test]
fn writes_in_place_reads_back_and_deletes() {
    let t = Temp::new();
    assert!(!read_design_model(t.root()).unwrap().exists);
    write_design_file(t.root(), "components/button.json", BUTTON, None).unwrap();
    write_design_file(t.root(), "components/button.json", &BUTTON.replace("Primary action", "Changed"), None).unwrap();
    assert_eq!(fs::read_dir(t.design("components")).unwrap().count(), 1, "no temporary files");
    let m = read_design_model_shared(t.root()).unwrap();
    assert_eq!(m.components[0]["purpose"], "Changed");
    assert!(m.gaps.is_empty());
    assert!(delete_design_file(t.root(), "components/button.json").unwrap());
    assert!(!delete_design_file(t.root(), "components/button.json").unwrap());
    assert!(read_design_model_shared(t.root()).unwrap().components.is_empty(), "the shared reading sees the change");
}

#[test]
fn bad_files_are_gaps_and_the_good_ones_still_load() {
    let t = Temp::new();
    t.put("components/button.json", BUTTON);
    t.put("components/broken.json", "{\n  \"key\": \"component:broken\",\n  \"purpose\": \"x\",,\n}\n");
    t.put("components/wrong.json", BUTTON);
    t.put("notes.txt", "x");
    t.put("components/Bad_Name.json", "{}");
    t.put("components/readme.md", "x");
    t.put("components/huge.json", &"x".repeat(limits::FILE_BYTES + 1));
    let outside = Temp::new();
    outside.put("secret.json", BUTTON);
    symlink(outside.design("secret.json"), t.design("components/secret.json")).unwrap();
    let m = read_design_model(t.root()).unwrap();
    assert_eq!(m.components.len(), 1);
    let message = |path: &str| m.gaps.iter().find(|g| g.path == path).map_or("", |g| g.message.as_str());
    assert!(message("components/broken.json").contains("invalid JSON"));
    assert!(m.gaps.iter().any(|g| g.path == "components/broken.json" && g.line.is_some()));
    assert!(message("components/wrong.json").contains("does not match the path"));
    assert!(message("notes.txt").contains("not part of the design layout"));
    assert!(message("components/Bad_Name.json").contains("does not fit the layout"));
    assert!(message("components/readme.md").contains("not a .json"));
    assert!(message("components/huge.json").contains("larger than"));
    assert!(message("components/secret.json").contains("symbolic link"));
    // the unparsed files stay in `files`: they feed the approval hash as they lie
    assert!(m.file("components/broken.json").is_some());
}

#[test]
fn the_collection_limit_holds_on_read_and_write() {
    let t = Temp::new();
    for i in 0..8 {
        t.put(&format!("brand.options/o{i}.json"), "{}");
    }
    let loaded = read_design_model(t.root()).unwrap();
    assert_eq!(loaded.gaps.iter().filter(|g| g.message.contains("over the limit")).count(), 8 - limits::BRAND_HISTORY);
    assert_eq!(code(write_design_file(t.root(), "brand.options/new.json", "{}", Some(&loaded))).as_deref(), Some("LIMIT"));
    write_design_file(t.root(), "brand.options/o0.json", "{}", Some(&loaded)).unwrap();
    assert_eq!(code(write_design_file(t.root(), "design.json", &"x".repeat(limits::FILE_BYTES + 1), None)).as_deref(), Some("LIMIT"));
}

#[test]
fn traversal_absolute_and_off_layout_paths_are_refused() {
    let bad = ["../outside.json", "components/../../x.json", "/etc/passwd", "C:/x.json", "screens/web/../../../x.json", "components//x.json", "components/Button.json", "random.json", "screens/web.json", ""];
    for path in bad {
        assert!(assert_layout_path(path).is_err(), "{path}");
    }
    assert_eq!(assert_layout_path("screens/web/orders.list.json").unwrap().2.as_deref(), Some("screen:web/orders.list"));
    let t = Temp::new();
    assert_eq!(code(write_design_file(t.root(), "../escape.json", "{}", None)).as_deref(), Some("UNSAFE"));
    assert_eq!(code(delete_design_file(t.root(), "../escape.json")).as_deref(), Some("UNSAFE"));
    assert_eq!(code(read_design_model("/definitely/not/here")).as_deref(), Some("ROOT"));
    assert_eq!(code(write_design_file("/definitely/not/here", "design.json", "{}", None)).as_deref(), Some("ROOT"));
}

#[test]
fn no_escape_through_links() {
    let outside = Temp::new();
    // .gora/design itself is a link out
    let a = Temp::new();
    fs::create_dir_all(a.0.join(".gora")).unwrap();
    symlink(&outside.0, a.0.join(".gora/design")).unwrap();
    assert_eq!(code(read_design_model(a.root())).as_deref(), Some("UNSAFE"));
    assert_eq!(code(write_design_file(a.root(), "components/x.json", BUTTON, None)).as_deref(), Some("UNSAFE"));
    // a folder inside is a link out
    let b = Temp::new();
    fs::create_dir_all(b.design("")).unwrap();
    symlink(&outside.0, b.design("components")).unwrap();
    assert_eq!(code(write_design_file(b.root(), "components/x.json", BUTTON, None)).as_deref(), Some("UNSAFE"));
    assert_eq!(fs::read_dir(&outside.0).unwrap().count(), 0);
    // the file itself is a link: neither write nor delete follows it
    let c = Temp::new();
    fs::create_dir_all(c.design("components")).unwrap();
    fs::write(outside.0.join("target.json"), "ORIGINAL").unwrap();
    symlink(outside.0.join("target.json"), c.design("components/x.json")).unwrap();
    assert_eq!(code(write_design_file(c.root(), "components/x.json", BUTTON, None)).as_deref(), Some("UNSAFE"));
    assert_eq!(code(delete_design_file(c.root(), "components/x.json")).as_deref(), Some("UNSAFE"));
    assert_eq!(fs::read_to_string(outside.0.join("target.json")).unwrap(), "ORIGINAL");
}

#[test]
fn the_lock_is_reentrant_and_takes_callers_in_turn() {
    let seen = Arc::new(Mutex::new(Vec::new()));
    let push = |seen: &Mutex<Vec<&'static str>>, what| seen.lock().unwrap().push(what);
    let (first_in, entered) = std::sync::mpsc::channel();
    let other = Arc::clone(&seen);
    let first = std::thread::spawn(move || {
        with_design_lock("/lock-test", || {
            first_in.send(()).unwrap();
            with_design_lock("/lock-test", || other.lock().unwrap().push("inner"));
            std::thread::sleep(Duration::from_millis(30));
            other.lock().unwrap().push("outer");
        });
    });
    entered.recv().unwrap();
    with_design_lock("/lock-test", || push(&seen, "next"));
    first.join().unwrap();
    assert_eq!(*seen.lock().unwrap(), ["inner", "outer", "next"]);
}

#[test]
fn a_picture_comes_only_from_the_chat_own_preview_folder() {
    let t = Temp::new();
    let preview = t.0.join("preview");
    for chat in ["chat-1", "chat-2"] {
        fs::create_dir_all(preview.join(chat)).unwrap();
        fs::write(preview.join(chat).join("shot.png"), b"x").unwrap();
    }
    let roots = vec![preview.to_string_lossy().into_owned()];
    let mine = format!("{}/chat-1/shot.png", roots[0]);
    let ok = |path: &str| resolve_shot_path(path, "chat-1", &roots).is_ok();
    assert!(ok(&mine));
    assert!(!ok("relative.png"));
    assert!(!ok(""));
    assert!(!ok(&format!("{mine}\0")));
    assert!(!ok(&format!("{}/chat-1/missing.png", roots[0])));
    assert!(!ok(&format!("{}/chat-2/shot.png", roots[0])));
    assert!(!ok(&format!("{}/chat-1/../chat-2/shot.png", roots[0])));
    assert!(!ok("/etc/hostname"));
    // a link is refused, also one pointing inside the same folder
    symlink(&mine, preview.join("chat-1/link.png")).unwrap();
    assert!(!ok(&format!("{}/chat-1/link.png", roots[0])));
    // a preview folder that is a link to another chat's folder does not open it
    symlink(preview.join("chat-2"), preview.join("chat-3")).unwrap();
    assert!(resolve_shot_path(&format!("{}/chat-2/shot.png", roots[0]), "chat-3", &roots).is_err());
    assert_eq!(preview_chat_dir_name("a/b:c d"), "a_b_c_d");
}
