//! The pages and top-level frames of a Figma file, for the picker.
use super::fnode::{get, get_opt, list, present, readable, str_of, string_of, string_or, to_num};
use super::import::device_of;
use crate::js;
use serde_json::{Value, json};

#[derive(Clone, Debug, PartialEq)]
pub struct OutlineFrame {
    pub id: String,
    pub name: String,
    pub node_type: String,
    pub w: f64,
    pub h: f64,
    pub dev: String,
    pub section: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OutlinePage {
    pub id: String,
    pub name: String,
    pub frames: Vec<OutlineFrame>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FileOutline {
    pub name: String,
    pub pages: Vec<OutlinePage>,
    pub frames: usize,
    pub truncated: bool,
}

impl FileOutline {
    pub fn to_value(&self) -> Value {
        let frame = |f: &OutlineFrame| {
            let mut v = json!({"id": f.id, "name": f.name, "type": f.node_type, "w": f.w, "h": f.h, "dev": f.dev});
            if let Some(s) = &f.section {
                v["section"] = Value::String(s.clone());
            }
            v
        };
        let pages: Vec<Value> = self.pages.iter().map(|p| json!({"id": p.id, "name": p.name, "frames": p.frames.iter().map(frame).collect::<Vec<_>>()})).collect();
        json!({"name": self.name, "pages": pages, "frames": self.frames, "truncated": self.truncated})
    }
}

pub const OUTLINE_MAX_FRAMES: usize = 2000;

struct Count {
    frames: usize,
    truncated: bool,
}

fn take(n: &Value, section: Option<&str>, frames: &mut Vec<OutlineFrame>, count: &mut Count) {
    if !n.is_object() && !n.is_array() {
        return;
    }
    if str_of(get(n, "type")) == Some("SECTION") {
        let name = string_or(get(n, "name"), "");
        for c in list(get(n, "children")) {
            take(c, Some(&name), frames, count);
        }
        return;
    }
    let kind = string_of(get(n, "type"));
    if !matches!(kind.as_str(), "FRAME" | "COMPONENT" | "COMPONENT_SET" | "INSTANCE") {
        return;
    }
    if count.frames >= OUTLINE_MAX_FRAMES {
        count.truncated = true;
        return;
    }
    let side = |abs: &str, size: &str| {
        let v = present(get_opt(get(n, "absoluteBoundingBox"), abs)).or_else(|| present(get_opt(get(n, "size"), size)));
        js::round(v.map_or(0.0, |v| to_num(Some(v))))
    };
    let (w, h) = (side("width", "x"), side("height", "y"));
    count.frames += 1;
    let id = string_of(get(n, "id"));
    frames.push(OutlineFrame { name: string_or(get(n, "name"), &id), id, node_type: kind, w, h, dev: device_of(w), section: section.filter(|s| !s.is_empty()).map(str::to_string) });
}

/// `file` is the REST shape: `{name?, document}`.
pub fn outline_of(file: &Value) -> Result<FileOutline, String> {
    super::deep(|| outline_file(file))
}

fn outline_file(file: &Value) -> Result<FileOutline, String> {
    let document = readable(get(readable(Some(file), "document")?, "document"), "type")?;
    let children: &[Value] = if str_of(get(document, "type")) == Some("CANVAS") { std::slice::from_ref(document) } else { list(get(document, "children")) };
    let mut count = Count { frames: 0, truncated: false };
    let mut pages = Vec::new();
    for page in children {
        if str_of(get(page, "type")) != Some("CANVAS") {
            continue;
        }
        let mut frames = Vec::new();
        for n in list(get(page, "children")) {
            take(n, None, &mut frames, &mut count);
        }
        pages.push(OutlinePage { id: string_of(get(page, "id")), name: string_or(get(page, "name"), "Page"), frames });
    }
    Ok(FileOutline { name: string_or(get(file, "name"), ""), pages, frames: count.frames, truncated: count.truncated })
}
