//! `detect.ts`: which front-end apps the repository holds and which stacks each one uses.
use super::files::{FileKind, ScanFile};
use super::js;
use super::model::ManifestApp;
use crate::jsre;
use crate::keys::slug;
use serde_json::{Map, Value};
use std::collections::HashSet;

/// One front-end app of the repository.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppRoot {
    pub id: String,
    pub name: String,
    /// Root-relative dir; `""` is the repository root.
    pub dir: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_name: Option<String>,
    pub stacks: Vec<&'static str>,
    /// Next.js route roots, root-relative.
    pub app_dirs: Vec<String>,
    pub pages_dirs: Vec<String>,
}

fn major_of(range: &str) -> Option<f64> {
    let digits = &range[range.find(|c: char| c.is_ascii_digit()).unwrap_or(range.len())..];
    jsre!(r"(\d+)(?:\.|\b)").captures(digits).and_then(|m| m[1].parse().ok())
}

fn norm_dir(d: Option<&str>) -> &str {
    let d = d.unwrap_or("");
    let d = d.strip_prefix("./").unwrap_or(d);
    let d = if d == "." { "" } else { d };
    d.trim_end_matches('/')
}

fn within(rel: &str, dir: &str) -> bool {
    dir.is_empty() || rel == dir || rel.strip_prefix(dir).is_some_and(|r| r.starts_with('/'))
}

fn next_roots(app_dir: &str, files: &[&ScanFile]) -> (Vec<String>, Vec<String>) {
    let has = |dir: &String| files.iter().any(|f| f.path.strip_prefix(dir.as_str()).is_some_and(|r| r.starts_with('/')));
    let join = |parts: &[&str]| parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    let pick = |leaf: &str| [join(&[app_dir, leaf]), join(&[app_dir, "src", leaf])].into_iter().filter(|d| has(d)).collect();
    (pick("app"), pick("pages"))
}

pub fn detect_apps<'t>(files: &[ScanFile], text: impl Fn(&str) -> Option<&'t str>, manifest: &[ManifestApp]) -> Vec<AppRoot> {
    // deepest packages first: a file belongs to the closest package.json
    let mut packages: Vec<&ScanFile> = files.iter().filter(|f| f.kind == FileKind::Package).collect();
    packages.sort_by_key(|p| std::cmp::Reverse(js::len(js::dir_of(&p.path))));
    let tailwind_css = jsre!(r#"@import\s+["']tailwindcss(?:\/[^"']*)?["']|@theme\b|@tailwind\s+(?:base|components|utilities)\b"#);
    let css_is_tailwind4 = |dir: &str| files.iter().any(|f| f.kind == FileKind::Style && within(&f.path, dir) && tailwind_css.is_match(text(&f.path).unwrap_or("")));

    let mut apps: Vec<AppRoot> = Vec::new();
    let mut claimed: Vec<String> = Vec::new();
    for pkg in packages {
        let Ok(json) = serde_json::from_str::<Value>(text(&pkg.path).unwrap_or("{}")) else { continue };
        let empty = Map::new();
        let json = match &json {
            Value::Object(o) => o,
            Value::Array(_) => &empty,
            _ => continue,
        };
        let dir = js::dir_of(&pkg.path);
        let mut deps: Map<String, Value> = Map::new();
        for field in ["dependencies", "devDependencies"] {
            if let Some(Value::Object(o)) = json.get(field) {
                deps.extend(o.iter().map(|(k, v)| (k.clone(), v.clone())));
            }
        }
        let siblings: Vec<&ScanFile> =
            files.iter().filter(|f| within(&f.path, dir) && !claimed.iter().any(|c| c != dir && within(&f.path, c))).collect();
        let prefix = if dir.is_empty() { 0 } else { dir.len() + 1 };
        let has = |re: &regex::Regex| siblings.iter().any(|f| f.path.get(prefix..).is_some_and(|n| !n.contains('/') && re.is_match(n)));
        let dep = |name: &str| deps.contains_key(name);
        let mut stacks = Vec::new();
        let (app_dirs, pages_dirs) = next_roots(dir, &siblings);
        let is_next = dep("next") || has(jsre!(r"^next\.config\.(js|mjs|cjs|ts|mts)$"));
        if is_next && !app_dirs.is_empty() {
            stacks.push("next-app");
        }
        if is_next && !pages_dirs.is_empty() {
            stacks.push("next-pages");
        }
        let rr = ["react-router", "react-router-dom", "@react-router/dev", "@react-router/node", "@react-router/fs-routes"].iter().any(|d| dep(d));
        if rr && dep("react") {
            stacks.push("react-router");
        }
        let tw = deps.get("tailwindcss");
        let tw4 = tw.and_then(Value::as_str).filter(|s| !s.is_empty()).is_some_and(|s| major_of(s).unwrap_or(0.0) >= 4.0)
            || ["@tailwindcss/vite", "@tailwindcss/postcss", "@tailwindcss/cli"].iter().any(|d| dep(d))
            || (tw.is_some() && css_is_tailwind4(dir));
        if tw4 {
            stacks.push("tailwind4");
        }
        let is_app = is_next || rr || (dep("react") && (has(jsre!(r"^vite\.config\.(js|mjs|cjs|ts|mts)$")) || dep("vite")));
        if !is_app {
            continue;
        }
        claimed.push(dir.to_owned());
        let package_name = json.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_owned);
        let name = package_name.clone().unwrap_or_else(|| if dir.is_empty() { "app".to_owned() } else { js::base_of(dir).to_owned() });
        apps.push(AppRoot { id: String::new(), name, dir: dir.to_owned(), package_name, stacks, app_dirs, pages_dirs });
    }
    apps.sort_by(|a, b| js::cmp_utf16(&a.dir, &b.dir));
    // ids: the manifest's app by dir, else the only manifest app for the only scanned app, else a slug of the name
    let mut used: HashSet<String> = HashSet::new();
    let count = apps.len();
    for app in &mut apps {
        let m = manifest.iter().find(|a| norm_dir(a.dir.as_deref()) == app.dir).or_else(|| (count == 1 && manifest.len() == 1).then(|| &manifest[0]));
        let package = app.package_name.as_deref().unwrap_or("");
        let unscoped = jsre!(r"^@[^/]+\/").replace(package, "");
        let mut id = match m {
            Some(m) => m.id.clone(),
            None => {
                let mut made = slug(&unscoped);
                // the folder's name is not tried for an app at the root
                if made.is_empty() && !app.dir.is_empty() {
                    made = slug(js::base_of(&app.dir));
                }
                if made.is_empty() { "web".to_owned() } else { made }
            }
        };
        let base = id.clone();
        let mut n = 2;
        while used.contains(&id) {
            id = format!("{base}-{n}");
            n += 1;
        }
        used.insert(id.clone());
        app.id = js::take(&id, 48);
    }
    apps
}
