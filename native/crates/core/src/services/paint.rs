//! Boards drawn with gora-paint in place of Node's browser, by Node's switch `paint`. What it declines (a board with something
//! it would not draw as Chromium does, a failure, the time limit) the browser draws as before.
//!
//! `paint.draw` serves the viewers and the code generator; `paint.compare` is their shadow run (the body is Chromium's PNG).
//! The canvas tool and the design tool draw through [`board`], [`sheet`] and [`stored_size`].
use crate::registry::{Plan, Service};
use crate::reply::{Reply, Request, fail, no_method, params};
use crate::sched::Lane;
use crate::services::canvas_view::{read, with_options};
use crate::wire::log;
use gora_canvas::raster::{Raster, decode_png};
use gora_canvas::render::{DocRef, RNode, RenderOptions, render_board};
use gora_canvas::review::{Boxes, TextMetrics};
use gora_canvas::tokens::CanvasTheme;
use gora_canvas::{Board, NodeType, js};
use gora_canvas_tool::{ByBrowser, Drawing, Measure, Picture, SheetItem};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Mode {
    #[default]
    Off,
    Shadow,
    On,
}

impl Mode {
    pub fn of(name: &str) -> Mode {
        match name {
            "on" => Mode::On,
            "shadow" => Mode::Shadow,
            _ => Mode::Off,
        }
    }
}

/// A board ready for a thread of the painter: the drawn tree, its stored size and the page's fonts.
// without the painter nothing reads them
#[cfg_attr(not(all(feature = "paint", target_os = "linux")), allow(dead_code))]
struct Page {
    tree: RNode,
    css: String,
    width: u32,
    /// `None`: as tall as its content.
    height: Option<f64>,
    /// The root's own size, 1 where it has none.
    stored: (u32, u32),
}

fn page(board: &Board, options: &RenderOptions<'_>, css: &str) -> Result<Page, String> {
    let tree = render_board(board, options).map_err(|e| e.to_string())?;
    let root = board.nodes.first().ok_or("a board without nodes")?;
    let side = |v: Option<f64>| js::max(1.0, js::round(v.unwrap_or(1.0))) as u32;
    let hug = root.layout_sizing_vertical.is_some_and(|s| s.as_str() == "HUG") || !root.h.is_some_and(|h| h > 0.0);
    Ok(Page { tree, css: css.to_owned(), width: side(root.w), height: if hug { None } else { root.h }, stored: (side(root.w), side(root.h)) })
}

/// How a page is photographed.
#[derive(Clone, Copy)]
// without the painter nothing reads them
#[cfg_attr(not(all(feature = "paint", target_os = "linux")), allow(dead_code))]
struct Look {
    scale: f32,
    /// Top and height in CSS px.
    band: Option<(f64, f64)>,
    /// The root's stored size, whatever the content takes.
    stored: bool,
}

impl Look {
    fn whole(scale: f32) -> Look {
        Look { scale, band: None, stored: false }
    }
}

struct Drawn {
    png: Vec<u8>,
    boxes: Boxes,
    text: TextMetrics,
    width: u32,
    height: u32,
    /// The height of the whole board when `height` is that of a band.
    total: u32,
}

#[cfg(all(feature = "paint", target_os = "linux"))]
mod painter {
    use super::{Drawn, Look, Page};
    use gora_canvas::tokens::CanvasTheme;
    use gora_paint::{Band, BandEvent, FontLibrary, Measure, Options, Renderer, SheetItem, Unsupported};
    use std::collections::VecDeque;
    use std::hash::{DefaultHasher, Hash, Hasher};
    use std::ops::ControlFlow;
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::mpsc::sync_channel;
    use std::sync::{Arc, Condvar, LazyLock, Mutex, MutexGuard, PoisonError};
    use std::time::Duration;

    /// Each has a renderer of its own: up to 192 MB of decoded pictures apiece.
    const WORKERS: usize = 2;
    const TIME_LIMIT: Duration = Duration::from_secs(10);
    /// An idle worker gives its memory back, as the idle browser is closed.
    const IDLE: Duration = Duration::from_secs(90);
    const FONT_SETS: usize = 4;

    type Job = Box<dyn FnOnce(&mut Option<Renderer>) + Send>;

    unsafe extern "C" {
        fn malloc_trim(pad: usize) -> i32;
    }

    struct Queue {
        jobs: Mutex<VecDeque<Job>>,
        ready: Condvar,
    }

    fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
        m.lock().unwrap_or_else(PoisonError::into_inner)
    }

    static QUEUE: LazyLock<Arc<Queue>> = LazyLock::new(|| {
        let queue = Arc::new(Queue { jobs: Mutex::default(), ready: Condvar::new() });
        for n in 0..WORKERS {
            let queue = queue.clone();
            // without a thread its jobs time out and the browser draws
            let _ = std::thread::Builder::new().name(format!("paint-{n}")).stack_size(16 << 20).spawn(move || work(&queue));
        }
        queue
    });

    fn work(queue: &Queue) {
        let mut renderer = None;
        loop {
            let mut jobs = lock(&queue.jobs);
            let job = loop {
                if let Some(job) = jobs.pop_front() {
                    break job;
                }
                if renderer.is_none() {
                    jobs = queue.ready.wait(jobs).unwrap_or_else(PoisonError::into_inner);
                    continue;
                }
                let (held, waited) = queue.ready.wait_timeout(jobs, IDLE).unwrap_or_else(PoisonError::into_inner);
                jobs = held;
                if waited.timed_out() && jobs.is_empty() {
                    renderer = None;
                    lock(&FONTS).clear();
                    // glibc keeps what was freed otherwise
                    unsafe { malloc_trim(0) };
                }
            };
            drop(jobs);
            if catch_unwind(AssertUnwindSafe(|| job(&mut renderer))).is_err() {
                // what a panic left behind is not drawn with again
                renderer = None;
            }
        }
    }

    pub fn spawn(job: Job) {
        lock(&QUEUE.jobs).push_back(job);
        QUEUE.ready.notify_one();
    }

    /// Runs `draw` on a worker and waits for it, no longer than a picture may take.
    fn run<T: Send + 'static>(draw: impl FnOnce(&mut Option<Renderer>) -> Result<T, String> + Send + 'static) -> Result<T, String> {
        let (tell, told) = sync_channel(1);
        let gone = Arc::new(AtomicBool::new(false));
        let left = gone.clone();
        spawn(Box::new(move |renderer| {
            if !left.load(Ordering::Relaxed) {
                let _ = tell.send(draw(renderer));
            }
        }));
        // a picture ahead in the queue may take its whole time
        told.recv_timeout(TIME_LIMIT * 2).unwrap_or_else(|e| {
            gone.store(true, Ordering::Relaxed);
            Err(format!("the painter gave no answer: {e}"))
        })
    }

    static FONTS: Mutex<Vec<(u64, Arc<FontLibrary>)>> = Mutex::new(Vec::new());

    /// The fonts of a page's `@font-face` text, read once.
    fn fonts(css: &str) -> Arc<FontLibrary> {
        let mut h = DefaultHasher::new();
        css.hash(&mut h);
        let key = h.finish();
        let mut kept = lock(&FONTS);
        if let Some(at) = kept.iter().position(|(k, _)| *k == key) {
            let found = kept.remove(at);
            kept.push(found);
        } else {
            if kept.len() >= FONT_SETS {
                kept.remove(0);
            }
            kept.push((key, Arc::new(FontLibrary::from_css(css))));
        }
        kept.last().map(|(_, f)| f.clone()).unwrap_or_else(|| Arc::new(FontLibrary::from_css(css)))
    }

    fn renderer<'a>(slot: &'a mut Option<Renderer>, css: Option<&str>) -> &'a mut Renderer {
        let renderer = slot.get_or_insert_with(|| {
            let mut r = Renderer::new(fonts(css.unwrap_or_default()));
            r.set_time_limit(TIME_LIMIT);
            // the callers keep the pictures they asked for
            r.set_picture_cache(0);
            r
        });
        if let Some(css) = css {
            renderer.use_fonts(fonts(css));
        }
        renderer
    }

    fn whole(unsupported: &[Unsupported]) -> Result<(), String> {
        match unsupported.first() {
            None => Ok(()),
            Some(u) => Err(format!("unsupported: {}", u.what)),
        }
    }

    fn drawn(m: Measure) -> Result<Drawn, String> {
        whole(&m.unsupported)?;
        Ok(Drawn { png: m.png, boxes: m.boxes, text: m.text, width: m.width, height: m.height, total: m.total })
    }

    fn one(r: &mut Renderer, page: &Page, look: Look) -> Result<Drawn, String> {
        if look.stored {
            return drawn(r.picture_sized(&page.tree, page.stored.0, page.stored.1).map_err(|e| e.to_string())?);
        }
        let band = look.band.map(|(top, height)| Band { top, height });
        let d = drawn(r.measure_tree(&page.tree, page.width, page.height, Options { scale: look.scale, band, no_png: false }).map_err(|e| e.to_string())?)?;
        as_stored(page, d.total)?;
        Ok(d)
    }

    /// The browser photographs a board of a fixed height at that height, whatever its content made of the root.
    fn as_stored(page: &Page, total: u32) -> Result<(), String> {
        if page.height.is_some() && total != page.stored.1 { Err("unsupported: a root that is not as tall as stored".into()) } else { Ok(()) }
    }

    /// The same on this thread, for a job that is already on a worker.
    pub fn here(slot: &mut Option<Renderer>, page: &Page, look: Look) -> Result<Drawn, String> {
        one(renderer(slot, Some(&page.css)), page, look)
    }

    pub fn measure(page: Page, look: Look) -> Result<Drawn, String> {
        run(move |slot| here(slot, &page, look))
    }

    /// The whole board as bands, top to bottom, from one layout; their boxes and text figures are not asked for.
    pub fn bands(page: Page, scale: f32, step: f64) -> Result<Vec<Drawn>, String> {
        run(move |slot| {
            let r = renderer(slot, Some(&page.css));
            let (mut out, mut refused) = (Vec::new(), None);
            let done = r.bands_tree(&page.tree, page.width, page.height, scale, step, |event| match event {
                BandEvent::Start { total, unsupported, .. } => {
                    refused = whole(unsupported).and_then(|()| as_stored(&page, total)).err();
                    if refused.is_some() { ControlFlow::Break(()) } else { ControlFlow::Continue(()) }
                }
                BandEvent::Band { png, width, height, total, .. } => {
                    out.push(Drawn { png, boxes: Default::default(), text: Default::default(), width, height, total });
                    ControlFlow::Continue(())
                }
            });
            let done = done.map_err(|e| e.to_string())?;
            match refused {
                Some(why) => Err(why),
                // what only drawing found
                None => whole(&done.unsupported).map(|()| out),
            }
        })
    }

    /// `items`: picture, width, height and label of each board.
    pub fn sheet(items: Vec<(Vec<u8>, u32, u32, String)>, theme: CanvasTheme) -> Result<(Vec<u8>, u32, u32), String> {
        run(move |slot| {
            let items: Vec<SheetItem<'_>> = items.iter().map(|(png, width, height, label)| SheetItem { png, width: *width, height: *height, label }).collect();
            let sheet = renderer(slot, None).contact_sheet(&items, theme).map_err(|e| e.to_string())?;
            whole(&sheet.unsupported)?;
            Ok((sheet.png, sheet.width, sheet.height))
        })
    }
}

#[cfg(not(all(feature = "paint", target_os = "linux")))]
mod painter {
    use super::{Drawn, Look, Page};
    use gora_canvas::tokens::CanvasTheme;

    const NONE: &str = "this build has no painter";
    pub struct Slot;

    pub fn spawn(job: Box<dyn FnOnce(&mut Slot) + Send>) {
        job(&mut Slot);
    }
    pub fn here(_: &mut Slot, _: &Page, _: Look) -> Result<Drawn, String> {
        Err(NONE.into())
    }
    pub fn measure(_: Page, _: Look) -> Result<Drawn, String> {
        Err(NONE.into())
    }
    pub fn bands(_: Page, _: f32, _: f64) -> Result<Vec<Drawn>, String> {
        Err(NONE.into())
    }
    pub fn sheet(_: Vec<(Vec<u8>, u32, u32, String)>, _: CanvasTheme) -> Result<(Vec<u8>, u32, u32), String> {
        Err(NONE.into())
    }
}

/// The kind of a refusal, without what the board holds.
fn kind(why: &str) -> String {
    why.splitn(3, ':').take(if why.starts_with("unsupported:") { 2 } else { 1 }).collect::<Vec<_>>().join(":")
}

fn declined(what: &str, why: &str) {
    log(&format!("paint: the browser draws {what} ({})", kind(why)));
}

const SHADOW_EVERY: Duration = Duration::from_secs(30);
static SHADOWING: AtomicBool = AtomicBool::new(false);
static SHADOWED: Mutex<Option<Instant>> = Mutex::new(None);

/// Held while a shadow drawing runs: one at a time, now and then, never on a loaded machine.
struct Turn;

impl Drop for Turn {
    fn drop(&mut self) {
        SHADOWING.store(false, Ordering::SeqCst);
    }
}

fn shadow_turn() -> Option<Turn> {
    let load: f64 = std::fs::read_to_string("/proc/loadavg").ok()?.split_whitespace().next()?.parse().ok()?;
    let cores = std::thread::available_parallelism().map_or(1, usize::from);
    let mut last = SHADOWED.lock().unwrap_or_else(PoisonError::into_inner);
    if load > cores as f64 * 0.75 || last.is_some_and(|at| at.elapsed() < SHADOW_EVERY) || SHADOWING.swap(true, Ordering::SeqCst) {
        return None;
    }
    *last = Some(Instant::now());
    Some(Turn)
}

/// The share of pixels that differ by more than 32 in some channel; what only one picture covers differs.
fn differing(a: &Raster, b: &Raster) -> f64 {
    let (w, h) = (a.width.min(b.width) as usize, a.height.min(b.height) as usize);
    let area = (a.width.max(b.width) as usize * a.height.max(b.height) as usize).max(1);
    let mut off = area - w * h;
    for y in 0..h {
        let row = |r: &Raster| y * r.width as usize * 4;
        let (ra, rb) = (&a.data[row(a)..][..w * 4], &b.data[row(b)..][..w * 4]);
        off += ra.as_chunks::<4>().0.iter().zip(rb.as_chunks::<4>().0).filter(|(p, q)| p.iter().zip(q.iter()).any(|(x, y)| x.abs_diff(*y) > 32)).count();
    }
    off as f64 / area as f64
}

/// Draws beside the browser's picture `theirs`, which took `ms`, and says in one line how they compare. Answers at once.
fn shadow(turn: Turn, what: &'static str, page: Page, look: Look, theirs: Vec<u8>, ms: u64) {
    painter::spawn(Box::new(move |slot| {
        let _turn = turn;
        let started = Instant::now();
        let line = match painter::here(slot, &page, look) {
            Ok(ours) => {
                let took = started.elapsed().as_millis();
                match (decode_png(&theirs), decode_png(&ours.png)) {
                    (Ok(a), Ok(b)) => format!("{}x{} browser, {}x{} paint, {:.3}% of pixels differ, browser {ms} ms, paint {took} ms", a.width, a.height, b.width, b.height, differing(&a, &b) * 100.0),
                    _ => "a picture cannot be read".to_string(),
                }
            }
            Err(why) => format!("declined ({}), browser {ms} ms", kind(&why)),
        };
        log(&format!("paint shadow {what}: {line}"));
    }));
}

/// The canvas tool's picture, boxes and text figures of a board.
pub fn board(mode: Mode, d: &Drawing<'_, '_>, browser: &mut ByBrowser<'_, Measure>) -> Result<Measure, String> {
    if mode == Mode::On {
        match page(d.board, d.options, d.css).and_then(|p| painter::measure(p, Look::whole(d.scale as f32))) {
            Ok(m) => return Ok(Measure { png: m.png, boxes: m.boxes, text: m.text, width: m.width, height: m.height }),
            Err(why) => declined("a board", &why),
        }
    }
    let started = Instant::now();
    let out = browser()?;
    if mode == Mode::Shadow
        && let Some(turn) = shadow_turn()
        && let Ok(p) = page(d.board, d.options, d.css)
    {
        shadow(turn, "board", p, Look::whole(d.scale as f32), out.png.clone(), started.elapsed().as_millis() as u64);
    }
    Ok(out)
}

/// The canvas tool's contact sheet. Its shadow run is that of the boards on it.
pub fn sheet(mode: Mode, items: &[SheetItem], theme: CanvasTheme, browser: &mut ByBrowser<'_, Picture>) -> Result<Picture, String> {
    if mode == Mode::On {
        let owned = items.iter().map(|i| (i.measure.png.clone(), i.measure.width, i.measure.height, i.label.clone())).collect();
        match painter::sheet(owned, theme) {
            Ok((png, width, height)) => return Ok(Picture { png, width, height }),
            Err(why) => declined("a contact sheet", &why),
        }
    }
    browser()
}

/// A board's picture at its stored size and scale 1 (`renderBoardPng`).
pub fn stored_size(mode: Mode, board: &Board, options: &RenderOptions<'_>, css: &str, browser: impl FnOnce() -> Result<Vec<u8>, String>) -> Result<Vec<u8>, String> {
    if mode == Mode::On {
        match page(board, options, css).and_then(|p| painter::measure(p, Look { scale: 1.0, band: None, stored: true })) {
            Ok(m) => return Ok(m.png),
            Err(why) => declined("a frame", &why),
        }
    }
    let started = Instant::now();
    let out = browser()?;
    if mode == Mode::Shadow
        && let Some(turn) = shadow_turn()
        && let Ok(p) = page(board, options, css)
    {
        shadow(turn, "frame", p, Look { scale: 1.0, band: None, stored: true }, out.clone(), started.elapsed().as_millis() as u64);
    }
    Ok(out)
}

#[derive(Deserialize)]
struct Window {
    top: f64,
    height: f64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draw {
    root: PathBuf,
    id: String,
    theme: String,
    /// The pictures of every board, as in `canvas.viewPage`.
    #[serde(default)]
    all: bool,
    scale: Option<f32>,
    band: Option<Window>,
    band_height: Option<f64>,
    /// The picture at the root's stored size.
    #[serde(default)]
    stored: bool,
    /// Only these boards make the document (the code generator builds from the approved ones).
    boards: Option<Vec<String>>,
    /// Of `compare`: what the browser took.
    #[serde(default)]
    ms: u64,
}

impl Draw {
    fn look(&self) -> Look {
        Look { scale: self.scale.unwrap_or(1.0), band: self.band.as_ref().map(|w| (w.top, w.height)), stored: self.stored }
    }
}

/// The board of a `paint.*` call as a page, from the files as `canvas.viewPage` reads them.
fn stored_page(p: &Draw) -> anyhow::Result<Page> {
    let (_, loaded) = read(&p.root)?;
    let chosen: Vec<Arc<Board>> = match &p.boards {
        Some(ids) => loaded.doc.boards.iter().filter(|b| ids.contains(&b.header.id)).cloned().collect(),
        None => loaded.doc.boards.to_vec(),
    };
    let Some(board) = chosen.iter().find(|b| b.header.id == p.id) else { return Err(fail("NOT_FOUND", "No such board")) };
    let component = |b: &&Arc<Board>| !Arc::ptr_eq(b, board) && b.nodes.iter().any(|n| matches!(n.node_type, NodeType::Component | NodeType::ComponentSet));
    let shown: Vec<&Board> = if p.all || p.boards.is_some() { chosen.iter().map(|b| &**b).collect() } else { std::iter::once(board).chain(chosen.iter().filter(component)).map(|b| &**b).collect() };
    let doc = DocRef { boards: &chosen, variables: &loaded.doc.variables };
    with_options(&p.root, doc, &shown, &p.theme, |options, css| page(board, options, css).map_err(|e| fail("RENDER", e)))
}

/// `value` says the sizes and the body is the PNG (of `bandHeight`: one after another); `{declined}` for the browser's turn.
fn draw(p: &Draw) -> anyhow::Result<Reply> {
    let page = stored_page(p)?;
    let look = p.look();
    let made = match p.band_height {
        Some(step) => painter::bands(page, look.scale, js::max(1.0, js::round(step))),
        None => painter::measure(page, look).map(|d| vec![d]),
    };
    let pictures = match made {
        Ok(pictures) => pictures,
        Err(why) => {
            declined("a view", &why);
            return Ok(json!({ "declined": kind(&why) }).into());
        }
    };
    let Some(first) = pictures.first() else { return Ok(json!({ "declined": "no picture" }).into()) };
    let parts: Vec<Value> = pictures.iter().map(|d| json!({ "height": d.height, "length": d.png.len() })).collect();
    let value = json!({ "width": first.width, "height": first.height, "total": first.total, "parts": parts });
    let body: Vec<u8> = pictures.into_iter().flat_map(|d| d.png).collect();
    Ok(Reply::new(value, body))
}

fn compare(p: &Draw, theirs: Vec<u8>) -> anyhow::Result<Reply> {
    if let Some(turn) = shadow_turn() {
        shadow(turn, "view", stored_page(p)?, p.look(), theirs, p.ms);
    }
    Ok(Value::Null.into())
}

pub struct Paint;

impl Service for Paint {
    fn plan(&self, method: &str, _params: &Value) -> Option<Plan> {
        matches!(method, "draw" | "compare").then(|| Lane::Heavy.into())
    }

    fn call(&self, request: Request) -> anyhow::Result<Reply> {
        match request.method.as_str() {
            "draw" => draw(&params(&request.params)?),
            "compare" => compare(&params(&request.params)?, request.body),
            other => Err(no_method(other)),
        }
    }
}
