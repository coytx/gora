//! Cases that the goldens do not reach.
use gora_scan::design::context::{ScanBudget, ScanContext, ScanOptions};
use gora_scan::design::serialize::write_design_atomic;

#[test]
fn a_banner_comment_is_not_a_merge_marker() {
    let dir = std::env::temp_dir().join(format!("gora-scan-banner-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    let text = "/* ====\n   title\n============================================ */\nexport const after = 1\n";
    std::fs::write(dir.join("a.ts"), text).expect("write");
    let ctx = ScanContext::create(dir.to_str().expect("utf8"), &ScanOptions::default());
    let file = ctx.source("a.ts").expect("parsed");
    assert_eq!(file.statements(0).count(), 1);
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_design_file_is_not_written_through_a_symlink() {
    let dir = std::env::temp_dir().join(format!("gora-scan-symlink-{}", std::process::id()));
    let outside = dir.join("outside");
    let root = dir.join("root");
    std::fs::create_dir_all(&outside).expect("temp dir");
    std::fs::create_dir_all(&root).expect("temp dir");
    std::os::unix::fs::symlink(&outside, root.join(".gora")).expect("symlink");
    let written = write_design_atomic(root.to_str().expect("utf8"), "brand.json", b"{}", 65_536);
    assert!(written.is_err());
    assert_eq!(std::fs::read_dir(&outside).expect("dir").count(), 0);
    std::fs::remove_dir_all(&dir).ok();
}

#[test]
fn a_file_budget_cut_is_reported() {
    let dir = std::env::temp_dir().join(format!("gora-scan-budget-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("temp dir");
    for i in 0..4 {
        std::fs::write(dir.join(format!("f{i}.ts")), "export const a = 1\n").expect("write");
    }
    let options = ScanOptions { budget: ScanBudget { max_files: 2, ..ScanBudget::default() }, ..ScanOptions::default() };
    let ctx = ScanContext::create(dir.to_str().expect("utf8"), &options);
    assert!(ctx.truncated());
    assert_eq!(ctx.files_scanned, 2);
    std::fs::remove_dir_all(&dir).ok();
}
