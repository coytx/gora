//! `buildGapReport`: the text for a scanner bug.
use crate::js::js_string;
use crate::structure::{list, number, objects, text};
use serde_json::{Map, Value};

/// `new Date(ms).toISOString().slice(0, 10)`; empty for a time `Date` cannot hold.
fn iso_day(ms: f64) -> String {
    if ms.is_nan() || ms.abs() > 8.64e15 {
        return String::new();
    }
    let days = (ms.trunc() / 86_400_000.0).floor() as i64;
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let full = if (0..=9999).contains(&year) { format!("{year:04}-{month:02}-{day:02}") } else { format!("{}{:06}-{month:02}-{day:02}", if year < 0 { '-' } else { '+' }, year.abs()) };
    full.chars().take(10).collect()
}

/// `view` is a row of [`super::store::to_view`].
pub fn gap_report(view: &Map<String, Value>) -> String {
    let show = |k: &str| view.get(k).map_or_else(|| "undefined".to_owned(), js_string);
    let joined = list(view, "stacks").iter().map(js_string).collect::<Vec<_>>().join(", ");
    let stacks = if joined.is_empty() && list(view, "stacks").is_empty() { "none detected".to_owned() } else { joined };
    let (kind, language) = (show("kind"), show("language"));
    let signature = text(view, "signature").filter(|s| !s.is_empty()).unwrap_or("(empty)");
    let installs = number(view, "installs").filter(|n| *n != 0.0).map_or_else(String::new, |_| format!(" across {} other install(s)", show("installs")));
    let mut lines = vec![
        format!("# Scanner gap: {kind} in {language}"),
        String::new(),
        format!("The AI agent found this {kind} in code, but the static scanner did not."),
        String::new(),
        format!("- Pattern: `{signature}`"),
        format!("- Pattern id: {}", show("id")),
        format!("- Language: {language}"),
        format!("- Frameworks (nearest manifest): {stacks}"),
        format!("- Seen {} time(s) in {} project(s){installs}", show("count"), show("projects")),
        format!("- First seen {}, last seen {}", iso_day(number(view, "firstSeen").unwrap_or(f64::NAN)), iso_day(number(view, "lastSeen").unwrap_or(f64::NAN))),
        format!("- Status: {}", show("status")),
        String::new(),
        "## Examples".into(),
        String::new(),
    ];
    if list(view, "examples").is_empty() {
        lines.push("No examples are kept (the scanner now finds them).".into());
    }
    for e in objects(view, "examples") {
        let filled = |k: &str| text(e, k).filter(|s| !s.is_empty());
        let project = filled("projectName").map_or_else(String::new, |p| format!("{p}: "));
        let line = number(e, "line").filter(|n| *n != 0.0).map_or_else(String::new, |n| format!(":{}", crate::js::number_to_string(n)));
        let name = filled("name").map_or_else(String::new, |n| format!(" ({n})"));
        lines.push(format!("- {project}`{}{line}`{name}", text(e, "file").unwrap_or("")));
        lines.push("  ```".into());
        lines.push(format!("  {}", text(e, "snippet").unwrap_or("")));
        lines.push("  ```".into());
    }
    let first_key = objects(view, "examples").next().and_then(|e| text(e, "key")).filter(|k| !k.is_empty());
    let example = first_key.map_or_else(String::new, |k| format!(" (for example `{k}`)"));
    let when = if stacks == "none detected" { "this language" } else { &stacks };
    lines.extend([
        String::new(),
        "## What the scanner should learn".into(),
        String::new(),
        format!("Recognise lines shaped like `{signature}` as a {kind} when the project uses {when}, and report the item with the same key the agent used{example}."),
        "Add the rule to the extractor (src/main/lib/structure/extract/), put one of the examples above into a fixture, and check that the item is found with exact confidence and the gap closes on the next scan.".into(),
    ]);
    lines.join("\n")
}
