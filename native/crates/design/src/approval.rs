//! `approval.ts` and `pipeline/approved.ts`: approval by content hash. Any edit after the owner approved a stage gives another
//! hash and the stage reads proposed again.
use crate::error::Result;
use crate::keys::{design_file_path, normalize_design_path, sha256_hex, stage_content_hash, stage_of_path};
use crate::profile::{Kv, save_approval};
use crate::store::{FileText, LoadedDesign};
use crate::model::text;
use serde_json::{Map, Value};
use std::collections::HashMap;

pub const STAGES: [&str; 2] = ["brand", "ux"];

#[derive(Clone, Debug)]
pub struct StageState {
    pub stage: &'static str,
    pub approved: bool,
    /// The hash of what the files say now.
    pub hash: String,
    pub files: usize,
    pub approved_at: Option<i64>,
    pub changed_since_approval: bool,
}

impl StageState {
    pub fn status(&self) -> &'static str {
        if self.approved { "approved" } else { "proposed" }
    }
}

pub fn stage_files<'a>(loaded: &'a LoadedDesign, stage: &'a str) -> impl Iterator<Item = &'a FileText> {
    loaded.files.iter().filter(move |f| stage_of_path(&f.path) == Some(stage))
}

pub fn stage_state(loaded: &LoadedDesign, approvals: &Map<String, Value>, stage: &'static str) -> StageState {
    let hash = stage_content_hash(stage, loaded.file_pairs());
    let entry = approvals.get(stage);
    let approved = entry.is_some_and(|a| text(a, "hash") == hash);
    StageState {
        stage,
        approved,
        files: stage_files(loaded, stage).count(),
        approved_at: entry.filter(|_| approved).and_then(|a| a.get("at")).and_then(Value::as_i64),
        changed_since_approval: !approved && entry.is_some(),
        hash,
    }
}

/// Brand, then ux.
pub fn stage_states(loaded: &LoadedDesign, approvals: &Map<String, Value>) -> [StageState; 2] {
    STAGES.map(|s| stage_state(loaded, approvals, s))
}

pub enum Approve {
    Ok { approvals: Map<String, Value>, hash: String },
    Refused(String),
}

/// Record the owner's approval of the stage as it is now.
pub fn approve_stage(kv: &dyn Kv, project: &str, stage: &str, loaded: &LoadedDesign, now: i64) -> Result<Approve> {
    if stage_files(loaded, stage).next().is_none() {
        return Ok(Approve::Refused("There is nothing to approve in this stage yet".into()));
    }
    let bad: Vec<String> = loaded
        .gaps
        .iter()
        .filter(|g| stage_of_path(&g.path) == Some(stage))
        .take(5)
        .map(|g| match g.line.filter(|&l| l > 0) {
            Some(line) => format!("{}:{line}", g.path),
            None => g.path.clone(),
        })
        .collect();
    if !bad.is_empty() {
        return Ok(Approve::Refused(format!("Fix the invalid files first: {}", bad.join(", "))));
    }
    let hash = stage_content_hash(stage, loaded.file_pairs());
    // the ux stage also remembers each file's own hash
    let files = (stage == "ux").then(|| stage_files(loaded, stage).map(|f| (normalize_design_path(&f.path).to_owned(), Value::from(sha256_hex(&f.content)))).collect());
    let approvals = save_approval(kv, project, stage, &hash, now, files)?;
    Ok(Approve::Ok { approvals, hash })
}

/// "approved", "changed" or "unapproved" for every screen, by key.
pub fn screen_approvals(loaded: &LoadedDesign, approvals: &Map<String, Value>) -> HashMap<String, &'static str> {
    let stage = stage_state(loaded, approvals, "ux");
    let ux = approvals.get("ux");
    let recorded = ux.and_then(|u| u.get("files")).and_then(Value::as_object);
    let hash_of: HashMap<&str, String> = loaded.files.iter().map(|f| (normalize_design_path(&f.path), sha256_hex(&f.content))).collect();
    loaded
        .screens
        .iter()
        .map(|s| {
            let key = text(s, "key");
            let state = if stage.approved {
                "approved"
            } else if ux.is_none() {
                "unapproved"
            } else {
                match (recorded, design_file_path(key)) {
                    (Some(recorded), Some(path)) => match recorded.get(&path).and_then(Value::as_str) {
                        None => "unapproved",
                        Some(was) if hash_of.get(path.as_str()).is_some_and(|h| h == was) => "approved",
                        Some(_) => "changed",
                    },
                    _ => "changed",
                }
            };
            (key.to_owned(), state)
        })
        .collect()
}
