//! `shared/design-scan.ts`: the stored scan, its limits and stable ids. Field order is the schema order, which is
//! the order the TypeScript stores and hashes.
use super::js;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const VERSION: u32 = 1;

pub mod limits {
    pub const ROUTES: usize = 600;
    pub const TOKENS: usize = 800;
    pub const COMPONENTS: usize = 500;
    pub const RAW_VALUES: usize = 500;
    pub const BINDINGS: usize = 1000;
    pub const DRIFT: usize = 1500;
    pub const STACKS: usize = 4;
    pub const ID: usize = 64;
    pub const NAME: usize = 120;
    pub const PATH: usize = 300;
    pub const TEXT: usize = 300;
    pub const ROUTE: usize = 200;
    pub const KEY: usize = 200;
    pub const VALUE: usize = 120;
    pub const ROUTE_FILES: usize = 60;
    pub const VARIANTS: usize = 40;
    pub const PROPS: usize = 60;
    pub const REASONS: usize = 8;
}

pub const SCAN_STACKS: [&str; 4] = ["next-app", "next-pages", "react-router", "tailwind4"];
const ROUTE_KINDS: [&str; 3] = ["next-app", "next-pages", "react-router"];
const CONFIDENCES: [&str; 3] = ["high", "medium", "low"];
const TOKEN_KINDS: [&str; 5] = ["color", "font", "space", "radius", "other"];
pub const DRIFT_STATUSES: [&str; 8] = [
    "missing-in-code", "extra-in-code", "token-diverged", "raw-value", "state-not-found", "unplanned-call", "binding-without-call", "request-gone",
];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Where {
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanRoute {
    pub id: String,
    pub app: String,
    pub route: String,
    pub file: String,
    pub kind: String,
    pub confidence: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub screen_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(deny_unknown_fields)]
pub struct TokenValues {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub light: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dark: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ScanToken {
    pub id: String,
    pub name: String,
    pub values: TokenValues,
    pub source: Where,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanComponent {
    pub id: String,
    pub name: String,
    pub file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub used_by: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variants: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub props: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ScanRawValue {
    pub file: String,
    pub colors: u32,
    pub sizes: u32,
    pub spacing: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ScanBinding {
    pub id: String,
    pub screen: String,
    pub endpoint: String,
    pub file: String,
    pub line: u32,
    pub matched: u32,
    pub unmatched: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ScanDrift {
    pub id: String,
    pub status: String,
    pub subject: String,
    pub message: String,
    #[serde(rename = "where", skip_serializing_if = "Option::is_none")]
    pub at: Option<Where>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probable: Option<bool>,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(deny_unknown_fields)]
pub struct Ignored {
    pub parallel: u32,
    pub intercepting: u32,
    pub layouts: u32,
    pub handlers: u32,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Default)]
#[serde(deny_unknown_fields)]
pub struct CallTotals {
    pub total: u32,
    pub matched: u32,
    pub unmatched: u32,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScanCoverage {
    pub files_scanned: u32,
    pub files_skipped: u32,
    pub truncated: bool,
    pub reasons: Vec<String>,
    pub ignored: Ignored,
    pub calls: CallTotals,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    pub duration_ms: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesignScan {
    pub version: u32,
    pub scanned_at: u64,
    pub branch: Option<String>,
    pub stacks: Vec<String>,
    pub routes: Vec<ScanRoute>,
    pub tokens: Vec<ScanToken>,
    pub components: Vec<ScanComponent>,
    pub raw_values: Vec<ScanRawValue>,
    pub bindings: Vec<ScanBinding>,
    pub drift: Vec<ScanDrift>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage: Option<ScanCoverage>,
}

impl DesignScan {
    pub fn empty(now: u64) -> DesignScan {
        DesignScan {
            version: VERSION, scanned_at: now, branch: None, stacks: vec![], routes: vec![], tokens: vec![], components: vec![], raw_values: vec![],
            bindings: vec![], drift: vec![], coverage: None,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.scanned_at == 0
            && self.stacks.len() + self.routes.len() + self.tokens.len() + self.components.len() + self.raw_values.len() + self.bindings.len() + self.drift.len() == 0
    }

    /// `parseDesignScan` of a stored value: `None` for anything the schema refuses.
    pub fn parse(json: &str) -> Option<DesignScan> {
        let value: Value = serde_json::from_str(json).ok()?;
        // an optional field is absent or has a value: only `branch` may be null
        if has_null(&value, true) {
            return None;
        }
        let scan: DesignScan = serde_json::from_value(value).ok()?;
        scan.is_valid().then_some(scan)
    }

    pub fn is_valid(&self) -> bool {
        use limits as l;
        self.version == VERSION
            && self.branch.as_deref().is_none_or(|b| text(b, l::NAME))
            && self.stacks.len() <= l::STACKS
            && self.stacks.iter().all(|s| SCAN_STACKS.contains(&s.as_str()))
            && self.routes.len() <= l::ROUTES
            && self.routes.iter().all(ScanRoute::is_valid)
            && self.tokens.len() <= l::TOKENS
            && self.tokens.iter().all(ScanToken::is_valid)
            && self.components.len() <= l::COMPONENTS
            && self.components.iter().all(ScanComponent::is_valid)
            && self.raw_values.len() <= l::RAW_VALUES
            && self.raw_values.iter().all(ScanRawValue::is_valid)
            && self.bindings.len() <= l::BINDINGS
            && self.bindings.iter().all(ScanBinding::is_valid)
            && self.drift.len() <= l::DRIFT
            && self.drift.iter().all(ScanDrift::is_valid)
            && self.coverage.as_ref().is_none_or(ScanCoverage::is_valid)
    }

    /// How many drift items each status has, in the order of `DRIFT_STATUSES`.
    pub fn drift_counts(&self) -> [(&'static str, u32); 8] {
        DRIFT_STATUSES.map(|s| (s, self.drift.iter().filter(|d| d.status == s).count() as u32))
    }
}

fn has_null(v: &Value, top: bool) -> bool {
    match v {
        Value::Null => true,
        Value::Array(a) => a.iter().any(|x| has_null(x, false)),
        Value::Object(o) => o.iter().any(|(k, x)| !(top && k == "branch" && x.is_null()) && has_null(x, false)),
        _ => false,
    }
}

/// `z.string().min(1).max(max)`
fn text(s: &str, max: usize) -> bool {
    !s.is_empty() && js::len(s) <= max
}
fn optional(s: &Option<String>, max: usize) -> bool {
    s.as_deref().is_none_or(|s| text(s, max))
}
fn list(s: &Option<Vec<String>>, count: usize, max: usize) -> bool {
    s.as_ref().is_none_or(|l| l.len() <= count && l.iter().all(|s| text(s, max)))
}
fn count(n: u32) -> bool {
    n <= 1_000_000
}
fn line(n: u32) -> bool {
    (1..=10_000_000).contains(&n)
}
fn valid_where(w: &Where) -> bool {
    text(&w.file, limits::PATH) && w.line.is_none_or(line)
}

impl ScanRoute {
    pub fn is_valid(&self) -> bool {
        use limits as l;
        text(&self.id, l::ID) && text(&self.app, l::NAME) && text(&self.route, l::ROUTE) && text(&self.file, l::PATH)
            && ROUTE_KINDS.contains(&self.kind.as_str()) && CONFIDENCES.contains(&self.confidence.as_str())
            && optional(&self.screen_key, l::KEY) && optional(&self.name, l::NAME) && list(&self.files, l::ROUTE_FILES, l::PATH)
    }
}
impl ScanToken {
    pub fn is_valid(&self) -> bool {
        use limits as l;
        text(&self.id, l::ID) && text(&self.name, l::NAME) && optional(&self.values.light, l::VALUE) && optional(&self.values.dark, l::VALUE)
            && optional(&self.values.default, l::VALUE) && valid_where(&self.source) && self.kind.as_deref().is_none_or(|k| TOKEN_KINDS.contains(&k))
    }
}
impl ScanComponent {
    pub fn is_valid(&self) -> bool {
        use limits as l;
        text(&self.id, l::ID) && text(&self.name, l::NAME) && text(&self.file, l::PATH) && self.line.is_none_or(line) && count(self.used_by)
            && list(&self.variants, l::VARIANTS, l::NAME) && list(&self.props, l::PROPS, l::NAME)
    }
}
impl ScanRawValue {
    pub fn is_valid(&self) -> bool {
        text(&self.file, limits::PATH) && count(self.colors) && count(self.sizes) && count(self.spacing)
    }
}
impl ScanBinding {
    pub fn is_valid(&self) -> bool {
        use limits as l;
        text(&self.id, l::ID) && text(&self.screen, l::KEY) && text(&self.endpoint, l::KEY) && text(&self.file, l::PATH) && line(self.line)
            && count(self.matched) && count(self.unmatched)
    }
}
impl ScanDrift {
    pub fn is_valid(&self) -> bool {
        use limits as l;
        let probable = self.probable == Some(true);
        text(&self.id, l::ID) && DRIFT_STATUSES.contains(&self.status.as_str()) && text(&self.subject, l::KEY) && text(&self.message, l::TEXT)
            && self.at.as_ref().is_none_or(valid_where) && probable == (self.status == "state-not-found")
    }
}
impl ScanCoverage {
    pub fn is_valid(&self) -> bool {
        let i = &self.ignored;
        let c = &self.calls;
        [self.files_scanned, self.files_skipped, i.parallel, i.intercepting, i.layouts, i.handlers, c.total, c.matched, c.unmatched].into_iter().all(count)
            && self.reasons.len() <= limits::REASONS
            && self.reasons.iter().all(|r| text(r, limits::TEXT))
            && optional(&self.fingerprint, limits::ID)
            && self.duration_ms <= 1_000_000
    }
}

// ---- stable ids ----
fn djb2(text: &str) -> String {
    let h = text.encode_utf16().fold(5381_u32, |h, c| h.wrapping_mul(33).wrapping_add(u32::from(c)));
    base36(h)
}

fn base36(mut n: u32) -> String {
    let mut out = Vec::new();
    loop {
        out.push(char::from_digit(n % 36, 36).unwrap_or('0'));
        n /= 36;
        if n == 0 {
            break;
        }
    }
    out.iter().rev().collect()
}

/// `scanId(kind, ...parts)`; an absent part is the empty string.
pub fn scan_id(kind: &str, parts: &[&str]) -> String {
    let joined = parts.iter().map(|p| js::trim(p).replace('\\', "/").to_lowercase()).collect::<Vec<_>>().join("\u{1f}");
    format!("{kind}-{}", djb2(&joined))
}

pub fn drift_id(status: &str, subject: &str, at: Option<&Where>) -> String {
    let line = at.and_then(|a| a.line).map(|l| l.to_string()).unwrap_or_default();
    scan_id(status, &[subject, at.map_or("", |a| a.file.as_str()), &line])
}
