//! `shared/design-findings.ts`: what checks report.
use serde::Serialize;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Violation {
    #[serde(rename = "where")]
    pub at: String,
    pub message: String,
    pub fix: String,
}

/// The result of one rule: its effective severity and what it found.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct RuleReport {
    pub id: String,
    pub severity: String,
    pub title: String,
    pub violations: Vec<Violation>,
}

/// A violation with its rule and severity, flat.
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Finding {
    pub rule: String,
    pub severity: String,
    #[serde(rename = "where")]
    pub at: String,
    pub message: String,
    pub fix: String,
}
