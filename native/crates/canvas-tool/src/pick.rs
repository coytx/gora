//! `provider/pick.ts`: the picture of a picked design direction becomes a board of the canvas on the screens page, and the
//! generation remembers which board it became.
use gora_canvas::format::{CANVAS_DIR, limits, serialize_index};
use gora_canvas::fs_store::CanvasStore;
use gora_canvas::fs_write::CanvasWriter;
use gora_canvas::{Board, BoardHeader, BoardStatus, Field, Node, NodeType, PageInfo, js, parse_field};
use gora_design::error::{DesignError, Result};
use gora_design::store::{real_root_of, write_atomic};
use gora_jsval::js_take;
use serde_json::{Value, json};
use std::path::Path;

const META_MAX: u64 = 64 * 1024;
const IMAGE_MAX: u64 = 8 * 1024 * 1024;

#[derive(Clone, Debug, Default)]
pub struct PickOptions {
    pub name: Option<String>,
    pub screen: Option<String>,
}

fn invalid(message: &str) -> DesignError {
    DesignError::new("INVALID", message)
}

fn gen_id_ok(id: &str) -> bool {
    id.strip_prefix('g').is_some_and(|r| (8..=24).contains(&r.len()) && r.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// A regular file under `.gora/design/` reached through plain folders.
fn read_design_file(root: &str, rel: &str, max: u64) -> Result<Option<Vec<u8>>> {
    let mut path = real_root_of(root)?;
    let mut parts: Vec<&str> = [".gora", "design"].into_iter().chain(rel.split('/')).collect();
    let Some(name) = parts.pop() else { return Ok(None) };
    for part in parts {
        path.push(part);
        if !path.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            return Ok(None);
        }
    }
    path.push(name);
    if !path.symlink_metadata().is_ok_and(|m| m.is_file() && m.len() <= max) {
        return Ok(None);
    }
    Ok(Some(std::fs::read(&path)?))
}

fn read_meta(root: &str, gen_id: &str) -> Option<Value> {
    if !gen_id_ok(gen_id) {
        return None;
    }
    let bytes = read_design_file(root, &format!("refs/{gen_id}/meta.json"), META_MAX).ok()??;
    let meta = gora_canvas::json::parse(&String::from_utf8_lossy(&bytes))?;
    meta.get("directions").is_some_and(Value::is_array).then_some(meta)
}

fn png_size(png: &[u8]) -> Option<(f64, f64)> {
    if png.len() < 24 || png[0] != 0x89 || png[1] != 0x50 {
        return None;
    }
    let be = |at: usize| f64::from(u32::from_be_bytes([png[at], png[at + 1], png[at + 2], png[at + 3]]));
    Some((be(16), be(20)))
}

fn node(id: String, node_type: NodeType, name: &str, fields: &[(Field, Value)]) -> Node {
    let mut out = Node::new(id, node_type, name);
    for (field, value) in fields {
        if let Ok(value) = parse_field(*field, value) {
            out.set(value);
        }
    }
    out
}

/// The caller holds the turn of this working copy.
pub(crate) fn pick_locked(store: &CanvasStore, writer: &CanvasWriter, root: &str, gen_id: &str, index: f64, options: &PickOptions) -> Result<String> {
    let Some(mut meta) = read_meta(root, gen_id) else { return Err(invalid("no such generation")) };
    let ready = meta["directions"].as_array().and_then(|d| d.iter().find(|i| i.get("index").and_then(Value::as_f64) == Some(index))).is_some_and(|d| d.get("state").and_then(Value::as_str) == Some("ready"));
    if !ready {
        return Err(invalid("this direction is not ready"));
    }
    let screen = options.screen.as_deref();
    if screen.is_some_and(|s| !crate::runner::screen_key(s)) {
        return Err(invalid("a screen is screen:<app>/<slug>"));
    }
    if index.fract() != 0.0 || !(0.0..=3.0).contains(&index) {
        return Err(DesignError::new("UNSAFE", "not a direction"));
    }
    let n = index as u8;
    let Some(png) = read_design_file(root, &format!("refs/{gen_id}/{n}/shot.png"), IMAGE_MAX)? else { return Err(invalid("this direction has no picture")) };
    let device = meta.get("device").and_then(Value::as_str).unwrap_or("").to_string();
    let (width, device_height) = match device.as_str() {
        "m390" => (390.0, 844.0),
        "web1200" => (1200.0, 800.0),
        _ => return Err(DesignError::plain("Cannot read properties of undefined (reading 'w')")),
    };
    // the picture is as tall as the page was drawn; the board keeps its proportions
    let height = match png_size(&png) {
        Some((w, h)) if w > 0.0 => js::max(1.0, js::min(4000.0, js::round(width * h / w))),
        _ => device_height,
    };
    let root_path = Path::new(root);
    let media = writer.write_canvas_media(root_path, &png, "png")?;
    let board_id = format!("p:{gen_id}:{n}");
    let loaded = store.read_canvas(root_path)?;
    let page = loaded.doc.index.pages.iter().find(|p| p.id == "screens");
    if page.is_none() {
        let mut next = loaded.doc.index.clone();
        next.pages.push(PageInfo { id: "screens".into(), name: "Экраны".into(), dir: "screens".into(), ..PageInfo::default() });
        write_atomic(root, &format!("{CANVAS_DIR}/index.json"), serialize_index(&next).as_bytes(), limits::META_BYTES)?;
    }
    let dir = page.map_or("screens", |p| p.dir.as_str());
    // to the right of the boards that are there (the same board picked again keeps its place)
    let same = loaded.doc.boards.iter().find(|b| b.header.id == board_id);
    let others = loaded.doc.boards.iter().filter(|b| b.header.page == "screens" && b.header.id != board_id);
    let (x, y) = match same {
        Some(b) => (b.header.x, b.header.y),
        None => (others.fold(-80.0, |right, b| js::max(right, b.header.x + b.nodes.first().and_then(|n| n.w).unwrap_or(0.0))) + 80.0, 0.0),
    };
    let name = match options.name.as_deref().map(js::trim).filter(|n| !n.is_empty()) {
        Some(name) => name.to_string(),
        None => {
            let Some(brief) = meta.get("brief").and_then(Value::as_str) else { return Err(DesignError::plain("Cannot read properties of undefined (reading 'replace')")) };
            let mut one_line = String::new();
            let mut space = false;
            for c in brief.chars() {
                if js::is_space(c) {
                    space = true;
                } else {
                    if std::mem::take(&mut space) {
                        one_line.push(' ');
                    }
                    one_line.push(c);
                }
            }
            if space {
                one_line.push(' ');
            }
            js_take(&one_line, 60).to_string()
        }
    };
    let frame_id = format!("f-{gen_id}-{n}");
    let mut data = serde_json::Map::new();
    if let Some(plugin) = meta.get("plugin") {
        data.insert("plugin".into(), plugin.clone());
    }
    data.insert("genId".into(), gen_id.into());
    data.insert("direction".into(), n.into());
    data.insert("ref".into(), format!("refs/{gen_id}/{n}").into());
    let at = |w: f64, h: f64| vec![(Field::X, json!(0)), (Field::Y, json!(0)), (Field::W, json!(w)), (Field::H, json!(h))];
    let mut fields = at(width, height);
    fields.extend([(Field::ClipsContent, json!(true)), (Field::Gora, json!({ "data": data }))]);
    let frame = node(frame_id.clone(), NodeType::Frame, &name, &fields);
    let mut fields = at(width, height);
    fields.push((Field::Fills, json!([{ "type": "IMAGE", "imageRef": media, "scaleMode": "FILL" }])));
    let mut image = node(format!("s-{gen_id}-{n}"), NodeType::Rectangle, "Снимок", &fields);
    image.p = Some(frame_id);
    let header = BoardHeader {
        id: board_id.clone(),
        name,
        page: "screens".into(),
        x,
        y,
        dev: Some(device),
        status: Some(BoardStatus::Draft),
        screen: screen.filter(|s| !s.is_empty()).map(str::to_string),
        ..BoardHeader::default()
    };
    writer.write_parsed_board(root_path, dir, Board { header, nodes: vec![frame, image] }, Vec::new())?;
    // read again: the generation may have moved on while the board was written
    gora_design::lock::with_design_lock(root, || -> Result<()> {
        let Some(fresh) = read_meta(root, gen_id) else { return Ok(()) };
        meta = fresh;
        if let Some(m) = meta.as_object_mut() {
            m.insert("pickedBoardId".into(), board_id.clone().into());
            m.insert("pickedIndex".into(), n.into());
        }
        write_atomic(root, &format!("refs/{gen_id}/meta.json"), gora_canvas::json::pretty_file(&meta).as_bytes(), META_MAX as usize)
    })?;
    Ok(board_id)
}
