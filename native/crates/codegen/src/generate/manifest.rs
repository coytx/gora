//! `.gora/design/codegen/manifest.json`
use super::{FileKind, Owner, Target};
use serde_json::{Map, Value};

#[derive(Clone, Debug, PartialEq)]
pub struct GeneratedView {
    pub board: String,
    pub dev: String,
    pub export_name: String,
    pub width: f64,
    pub height: f64,
    pub hash: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GeneratedScreen {
    pub key: String,
    pub base: String,
    pub dir: String,
    pub route: String,
    pub views: Vec<GeneratedView>,
    pub view_path: String,
    pub container_path: String,
    pub fixtures_path: String,
    pub bindings: Vec<String>,
    /// The hashes of every frame together: changes when any frame does.
    pub hash: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ManifestFile {
    pub path: String,
    pub sha256: String,
    pub kind: FileKind,
    pub owner: Owner,
    pub screen: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CodegenManifest {
    pub generator: &'static str,
    pub target: Target,
    pub screens: Vec<GeneratedScreen>,
    pub files: Vec<ManifestFile>,
    pub fonts: Vec<String>,
    pub warnings: Vec<String>,
}

fn object<const N: usize>(entries: [(&str, Value); N]) -> Value {
    Value::Object(entries.into_iter().map(|(k, v)| (k.to_string(), v)).collect::<Map<_, _>>())
}

fn strings(list: &[String]) -> Value {
    Value::Array(list.iter().map(|s| Value::from(s.as_str())).collect())
}

fn view(v: &GeneratedView) -> Value {
    object([
        ("board", v.board.as_str().into()),
        ("dev", v.dev.as_str().into()),
        ("exportName", v.export_name.as_str().into()),
        ("width", v.width.into()),
        ("height", v.height.into()),
        ("hash", v.hash.as_str().into()),
    ])
}

fn screen(s: &GeneratedScreen) -> Value {
    object([
        ("key", s.key.as_str().into()),
        ("base", s.base.as_str().into()),
        ("dir", s.dir.as_str().into()),
        ("route", s.route.as_str().into()),
        ("views", Value::Array(s.views.iter().map(view).collect())),
        ("viewPath", s.view_path.as_str().into()),
        ("containerPath", s.container_path.as_str().into()),
        ("fixturesPath", s.fixtures_path.as_str().into()),
        ("bindings", strings(&s.bindings)),
        ("hash", s.hash.as_str().into()),
    ])
}

fn file(f: &ManifestFile) -> Value {
    let mut out = object([("path", f.path.as_str().into()), ("sha256", f.sha256.as_str().into()), ("kind", f.kind.as_str().into()), ("owner", f.owner.as_str().into())]);
    if let (Value::Object(map), Some(screen)) = (&mut out, &f.screen) {
        map.insert("screen".into(), screen.as_str().into());
    }
    out
}

impl CodegenManifest {
    /// The bytes of the file: `JSON.stringify(manifest, null, 2)` and a newline.
    pub fn to_json(&self) -> String {
        gora_canvas::json::pretty_file(&object([
            ("generator", self.generator.into()),
            ("target", self.target.as_str().into()),
            ("screens", Value::Array(self.screens.iter().map(screen).collect())),
            ("files", Value::Array(self.files.iter().map(file).collect())),
            ("fonts", strings(&self.fonts)),
            ("warnings", strings(&self.warnings)),
        ]))
    }
}
