//! `snapshot.ts`: what the tool's `get` and the tab's `design.get` show: stages, counts, claims, gaps, overview, pipeline.
use crate::approval::{StageState, stage_states};
use crate::checks::{blocking_count, build_design_overview, run_model_checks, OVERVIEW_FINDINGS_CAP};
use crate::error::Result;
use crate::host::Host;
use crate::pipeline::status::{PipelineInput, PipelineView, compute_pipeline};
use crate::profile::{Claim, load_approvals, load_claims};
use crate::store::{LoadedDesign, read_design_model};
use serde_json::{Map, Value, json};
use std::collections::HashMap;

pub struct Snapshot {
    pub exists: bool,
    /// Brand, then ux.
    pub stages: [StageState; 2],
    pub counts: Value,
    pub blocking: usize,
    pub claims: Vec<Claim>,
    pub overview: Value,
    pub pipeline: PipelineView,
}

fn stage_value(s: &StageState) -> Value {
    let mut out = Map::new();
    out.insert("stage".into(), s.stage.into());
    out.insert("status".into(), s.status().into());
    out.insert("hash".into(), s.hash.clone().into());
    out.insert("files".into(), s.files.into());
    if let Some(at) = s.approved_at {
        out.insert("approvedAt".into(), at.into());
    }
    out.insert("changedSinceApproval".into(), s.changed_since_approval.into());
    Value::Object(out)
}

impl Snapshot {
    /// The `DesignSnapshot` object.
    pub fn to_value(&self, loaded: &LoadedDesign) -> Value {
        let stages: Map<String, Value> = self.stages.iter().map(|s| (s.stage.to_owned(), stage_value(s))).collect();
        json!({
            "exists": self.exists,
            "stages": stages,
            "counts": self.counts,
            "blocking": self.blocking,
            "gaps": loaded.gaps.iter().map(|g| g.to_value()).collect::<Vec<_>>(),
            "claims": self.claims,
            "overview": self.overview,
            "pipeline": self.pipeline,
        })
    }
}

pub fn snapshot_of(host: &dyn Host, loaded: &LoadedDesign, project: &str, now: i64) -> Snapshot {
    let model = loaded.model();
    let tokens = model.all_tokens().count();
    let reports = run_model_checks(&model, None);
    let claims = load_claims(host.kv(), project, now);
    let claimed_by: HashMap<String, String> = claims.iter().map(|c| (c.key.clone(), c.by.clone())).collect();
    Snapshot {
        exists: loaded.exists,
        stages: stage_states(loaded, &load_approvals(host.kv(), project)),
        counts: json!({
            "screens": loaded.screens.len(), "components": loaded.components.len(), "journeys": loaded.journeys.len(),
            "tokens": tokens, "brandOptions": loaded.brand_options.len(), "gaps": loaded.gaps.len(),
        }),
        blocking: blocking_count(&reports),
        overview: build_design_overview(&model, &reports, &claimed_by, OVERVIEW_FINDINGS_CAP),
        pipeline: compute_pipeline(host, &PipelineInput { loaded, project_id: project, now, reports: &reports }),
        claims,
    }
}

/// The working copy read and summarised.
pub fn build_snapshot(host: &dyn Host, project: &str, root: &str) -> Result<(LoadedDesign, Snapshot)> {
    let loaded = read_design_model(root)?;
    let snapshot = snapshot_of(host, &loaded, project, host.now());
    Ok((loaded, snapshot))
}
