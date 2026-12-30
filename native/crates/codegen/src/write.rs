//! Writing a generation to a project: generated files are rewritten, agent-owned files are written once, and a generated file that
//! someone edited by hand since the last run is not overwritten (the conflict is reported).
use crate::CodegenError;
use crate::generate::{Content, FileKind, GenerateResult, MANIFEST_PATH, Owner, latin1_sha256, sha256_hex};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct WriteReport {
    pub written: Vec<String>,
    pub kept: Vec<String>,
    pub conflicts: Vec<String>,
}

pub(crate) fn read_json(file: &Path) -> Option<Value> {
    let bytes = std::fs::read(file).ok()?;
    gora_canvas::json::parse(&String::from_utf8_lossy(&bytes))
}

/// The manifest of the last run; `None` when it is missing, unreadable or `null`.
pub fn read_manifest(root: &Path) -> Option<Value> {
    read_json(&root.join(MANIFEST_PATH)).filter(|v| !v.is_null())
}

/// Path to the hash the last run recorded.
fn known_hashes(manifest: Option<&Value>) -> Result<HashMap<String, String>, CodegenError> {
    let bad = CodegenError::Malformed("the manifest of generated code");
    let files = match manifest.and_then(|m| m.get("files")) {
        None | Some(Value::Null) => return Ok(HashMap::new()),
        Some(Value::Array(files)) => files,
        Some(_) => return Err(bad),
    };
    let mut out = HashMap::new();
    for f in files {
        if f.is_null() {
            return Err(bad);
        }
        if let Some(path) = f.get("path").and_then(Value::as_str) {
            match f.get("sha256").and_then(Value::as_str) {
                Some(sha) => out.insert(path.to_string(), sha.to_string()),
                None => out.remove(path),
            };
        }
    }
    Ok(out)
}

/// `path.resolve`: `.` and `..` are taken out by the text alone.
pub(crate) fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other),
        }
    }
    out
}

pub fn write_generated(root: &Path, result: &GenerateResult, force: bool) -> Result<WriteReport, CodegenError> {
    let mut report = WriteReport::default();
    let before = known_hashes(read_manifest(root).as_ref())?;
    let base = normalize(&std::path::absolute(root)?);
    for f in &result.files {
        let target = normalize(&base.join(gora_canvas::render::units::settle(f.path.clone())));
        if !target.starts_with(&base) || f.path.contains('\0') {
            return Err(CodegenError::Outside(f.path.clone()));
        }
        let rel = f.path.replace('\\', "/");
        if f.kind != FileKind::Manifest && !force && !rel.starts_with("src/") && !rel.starts_with("public/") {
            report.conflicts.push(f.path.clone());
            continue;
        }
        let present = target.metadata().is_ok();
        if f.owner == Owner::Agent && present {
            report.kept.push(f.path.clone());
            continue;
        }
        if f.owner == Owner::Generated && present && f.kind != FileKind::Manifest && !force {
            // read the way the new content is given: a text file hashed as bytes never matches once it holds a non-ASCII letter
            let bytes = std::fs::read(&target)?;
            let on_disk = match f.content {
                Content::Text(_) => sha256_hex(&String::from_utf8_lossy(&bytes)),
                Content::Bytes(_) => latin1_sha256(&bytes),
            };
            if on_disk != f.content.sha256() && before.get(&f.path) != Some(&on_disk) {
                report.conflicts.push(f.path.clone());
                continue;
            }
        }
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::write(&target, f.content.bytes())?;
        report.written.push(f.path.clone());
    }
    Ok(report)
}
