//! `facts.ts`: what the extractors hand to the driver, drift, extraction and the checks.
use super::types::{CallTotals, Ignored, ScanBinding, ScanComponent, ScanCoverage, ScanRoute, ScanToken};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// A request of the server structure.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EndpointFact {
    pub key: String,
    pub method: String,
    pub path: String,
    pub in_code: bool,
    pub approved: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RawFact {
    pub file: String,
    pub colors: u32,
    pub sizes: u32,
    pub spacing: u32,
    pub lines: Vec<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CallFact {
    pub file: String,
    pub line: u32,
    pub method: String,
    pub call_key: String,
    pub endpoint: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct ScreenCall {
    #[serde(flatten)]
    pub call: CallFact,
    pub screen: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct StateEvidence {
    pub found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct StateHints {
    pub loading: StateEvidence,
    pub empty: StateEvidence,
    pub error: StateEvidence,
}

/// Route id -> hints, in the order of the routes.
pub type States = Vec<(String, StateHints)>;

/// A fact route keeps the order its keys were set in (`name` before `screenKey`), unlike the stored scan's schema order.
fn fact_routes<S: serde::Serializer>(routes: &[ScanRoute], s: S) -> Result<S::Ok, S::Error> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Row<'a> {
        id: &'a str,
        app: &'a str,
        route: &'a str,
        file: &'a str,
        kind: &'a str,
        confidence: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        name: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        screen_key: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        files: Option<&'a [String]>,
    }
    s.collect_seq(routes.iter().map(|r| Row {
        id: &r.id,
        app: &r.app,
        route: &r.route,
        file: &r.file,
        kind: &r.kind,
        confidence: &r.confidence,
        name: r.name.as_deref(),
        screen_key: r.screen_key.as_deref(),
        files: r.files.as_deref(),
    }))
}

fn states_object<S: serde::Serializer>(states: &States, s: S) -> Result<S::Ok, S::Error> {
    let mut map = Map::new();
    for (id, hints) in states {
        map.insert(id.clone(), serde_json::to_value(hints).unwrap_or(Value::Null));
    }
    map.serialize(s)
}

#[derive(Serialize, Clone, Debug)]
pub struct ScanFacts {
    pub stacks: Vec<String>,
    #[serde(serialize_with = "fact_routes")]
    pub routes: Vec<ScanRoute>,
    pub tokens: Vec<ScanToken>,
    pub components: Vec<ScanComponent>,
    pub raw: Vec<RawFact>,
    pub bindings: Vec<ScanBinding>,
    pub calls: Vec<ScreenCall>,
    #[serde(serialize_with = "states_object")]
    pub states: States,
    pub coverage: ScanCoverage,
}

#[derive(Default)]
pub struct Routes {
    pub routes: Vec<ScanRoute>,
    pub ignored: Ignored,
}

pub struct BindResult {
    pub bindings: Vec<ScanBinding>,
    pub calls: Vec<ScreenCall>,
    pub totals: CallTotals,
    /// Route id -> the files that belong to that screen alone.
    pub files: std::collections::HashMap<String, Vec<String>>,
}
