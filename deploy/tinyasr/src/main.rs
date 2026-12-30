//! Speech recognition for Gora: TinyASR (small int4 models, 75 languages) on the CPU.
//!
//! - `POST /v1/audio/transcriptions`: the part of the OpenAI API Gora uses (multipart `file`, `language`,
//!   `response_format`), plus `hotwords` (one per line: names the recognizer should lean to) and `prefer` (the languages
//!   expected when none is given). A language without a model → 404, and Gora asks whisper.
//! - `GET /v1/models`: one model with its languages, as the studio lists speech servers.
//! - `GET /v1/stream` (WebSocket): live dictation. `{"type":"start","language","hotwords":[]}`, then PCM16 16 kHz mono
//!   frames, then `{"type":"eos"}`; back come `{"type":"partial","text"}` and one `{"type":"final","text","language"}`.
mod audio;
mod packs;

use axum::{
    Json, Router,
    extract::{
        DefaultBodyLimit, Multipart, State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{SinkExt, StreamExt};
use packs::{Packs, plain};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::Arc, sync::mpsc, time::Instant};
use tinyasr::{DEFAULT_BEAM, Event, Options, SAMPLE_RATE, Session, Transcription, Word};
use tokio::sync::Semaphore;

const MAX_BYTES: usize = 64 * 1024 * 1024;
const MAX_HOTWORDS: usize = 200;
/// Speech heard before the language of a live dictation is decided.
const DETECT_AFTER: usize = SAMPLE_RATE as usize * 5 / 2;
/// Silence put before every recording: a phrase that starts at the very first sample (a push-to-talk recording usually
/// does) otherwise loses words or all of them. Measured on 192 recordings: 8.2 % of words wrong with it, 8.9 % without;
/// with noise 10.5 % and 14.0 %.
const HEAD: usize = SAMPLE_RATE as usize / 2;
/// Silence after it, and a normal loudness: for the second try, when nothing was heard.
const TAIL: usize = SAMPLE_RATE as usize;
/// How strongly the hotwords are preferred: phrases with their words 32 % wrong instead of 48 %, other speech unchanged.
const HOTWORD_SCORE: f32 = 2.0;
const MAX_LIVE: usize = SAMPLE_RATE as usize * 60 * 10;

struct App {
    packs: Packs,
    /// Recordings decoded at once; a live dictation takes a place of its own.
    turns: Semaphore,
    live: Arc<Semaphore>,
}

fn text_of(words: &[Word]) -> String {
    let mut out = String::new();
    for word in words {
        let is_break = word.text.starts_with('\n');
        if !(out.is_empty() || word.join || is_break || out.ends_with('\n')) {
            out.push(' ');
        }
        out.push_str(&word.text);
    }
    out.trim().to_string()
}

/// The recording with silence before it; `again`: also after it, and at a normal loudness.
fn prepared(audio: &[f32], again: bool) -> Vec<f32> {
    let peak = audio.iter().fold(0.0f32, |a, b| a.max(b.abs()));
    let gain = if again && peak > 0.0 { (0.8 / peak).min(10.0) } else { 1.0 };
    let mut out = vec![0.0; HEAD];
    out.extend(audio.iter().map(|x| x * gain));
    out.resize(out.len() + if again { TAIL } else { 0 }, 0.0);
    out
}

fn hotword_list(lines: &str) -> Vec<String> {
    lines.lines().map(str::trim).filter(|l| l.chars().count() > 1).take(MAX_HOTWORDS).map(str::to_string).collect()
}

struct Heard {
    language: String,
    seconds: f32,
    pieces: Vec<Vec<Word>>,
}

enum Failed {
    NoModel(String),
    Broken(String),
}

fn recognize(packs: &Packs, audio: &[f32], language: &str, prefer: &[String], hotwords: &[String]) -> Result<Heard, Failed> {
    let seconds = audio.len() as f32 / SAMPLE_RATE as f32;
    let language = if language.is_empty() {
        match packs.detect(audio, prefer) {
            Some(found) => found,
            None => return Ok(Heard { language: "und".into(), seconds, pieces: Vec::new() }),
        }
    } else {
        language.to_string()
    };
    if !packs.has(&language) {
        return Err(Failed::NoModel(format!("no model for «{language}»")));
    }
    let models = packs.get(&language).map_err(Failed::Broken)?;
    let phrases: Vec<&str> = hotwords.iter().map(String::as_str).collect();
    let head = HEAD as f32 / SAMPLE_RATE as f32;
    let real = |t: f32| (t - head).clamp(0.0, seconds);
    for again in [false, true] {
        let mut job = Transcription::new(&models, &language, DEFAULT_BEAM).map_err(Failed::Broken)?;
        if !phrases.is_empty() {
            job.set_context_phrases(&phrases, HOTWORD_SCORE);
        }
        job.push(&prepared(audio, again));
        job.finish();
        let pieces: Vec<Vec<Word>> = job.map(|piece| piece.into_iter().map(|w| Word { start: real(w.start), end: real(w.end), ..w }).collect()).collect();
        if pieces.iter().any(|p| !p.is_empty()) {
            return Ok(Heard { language, seconds, pieces });
        }
    }
    Ok(Heard { language, seconds, pieces: Vec::new() })
}

fn refuse(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(json!({ "error": { "message": message.into() } }))).into_response()
}

async fn transcriptions(State(app): State<Arc<App>>, mut form: Multipart) -> Response {
    let (mut file, mut language, mut format, mut hotwords, mut prefer, mut with_words) = (None, String::new(), String::new(), Vec::new(), Vec::new(), false);
    loop {
        let field = match form.next_field().await {
            Ok(Some(field)) => field,
            Ok(None) => break,
            Err(e) => return refuse(e.status(), e.body_text()),
        };
        let name = field.name().unwrap_or("").to_string();
        if name == "file" {
            match field.bytes().await {
                Ok(bytes) => file = Some(bytes.to_vec()),
                Err(e) => return refuse(e.status(), e.body_text()),
            }
            continue;
        }
        let value = field.text().await.unwrap_or_default();
        match name.as_str() {
            "language" => language = plain(&value),
            "response_format" => format = value,
            "hotwords" => hotwords = hotword_list(&value),
            "prefer" => prefer = value.split(',').map(plain).filter(|c| !c.is_empty()).collect(),
            "timestamp_granularities[]" => with_words |= value == "word",
            _ => {}
        }
    }
    let Some(file) = file.filter(|f: &Vec<u8>| !f.is_empty()) else { return refuse(StatusCode::BAD_REQUEST, "no recording") };
    if matches!(language.as_str(), "auto" | "und") {
        language.clear();
    }
    if !language.is_empty() && !app.packs.has(&language) {
        return refuse(StatusCode::NOT_FOUND, format!("no model for «{language}»"));
    }
    let samples = match audio::decode(file).await {
        Ok(samples) => samples,
        Err(e) => return refuse(StatusCode::BAD_REQUEST, e),
    };
    let Ok(_turn) = app.turns.acquire().await else { return refuse(StatusCode::SERVICE_UNAVAILABLE, "stopping") };
    let worker = app.clone();
    let heard = tokio::task::spawn_blocking(move || recognize(&worker.packs, &samples, &language, &prefer, &hotwords)).await;
    let heard = match heard {
        Ok(Ok(heard)) => heard,
        Ok(Err(Failed::NoModel(e))) => return refuse(StatusCode::NOT_FOUND, e),
        Ok(Err(Failed::Broken(e))) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, e),
        Err(e) => return refuse(StatusCode::INTERNAL_SERVER_ERROR, format!("recognition stopped: {e}")),
    };
    let spoken: Vec<Word> = heard.pieces.concat();
    let mut answer = json!({ "text": text_of(&spoken), "language": heard.language });
    if format == "verbose_json" {
        answer["task"] = json!("transcribe");
        answer["duration"] = json!(heard.seconds);
        answer["segments"] = heard
            .pieces
            .iter()
            .filter_map(|piece| {
                let words: Vec<&Word> = piece.iter().filter(|w| !w.text.starts_with('\n')).collect();
                Some((words.first()?.start, words.last()?.end, text_of(piece)))
            })
            .enumerate()
            .map(|(id, (start, end, text))| json!({ "id": id, "start": start, "end": end, "text": text }))
            .collect::<Value>();
        if with_words {
            answer["words"] = spoken.iter().filter(|w| !w.text.starts_with('\n')).map(|w| json!({ "word": w.text, "start": w.start, "end": w.end })).collect::<Value>();
        }
    }
    Json(answer).into_response()
}

enum Live {
    Audio(Vec<f32>),
    End,
}

struct Start {
    language: String,
    prefer: Vec<String>,
    hotwords: Vec<String>,
}

fn start_of(message: &str) -> Option<Start> {
    let value: Value = serde_json::from_str(message).ok()?;
    if value["type"] != "start" {
        return None;
    }
    let list = |key: &str| value[key].as_array().map(|a| a.iter().filter_map(|v| v.as_str()).map(str::to_string).collect::<Vec<_>>()).unwrap_or_default();
    let language = plain(value["language"].as_str().unwrap_or(""));
    Some(Start {
        language: if matches!(language.as_str(), "auto" | "und") { String::new() } else { language },
        prefer: list("prefer").iter().map(|c| plain(c)).collect(),
        hotwords: hotword_list(&list("hotwords").join("\n")),
    })
}

/// One dictation, on a thread of its own: the session reads the audio as it comes and says what changed.
fn dictate(packs: &Packs, start: Start, audio: mpsc::Receiver<Live>, say: impl Fn(Value)) -> Result<(), String> {
    let mut heard: Vec<f32> = Vec::new();
    let mut ended = false;
    let mut language = start.language;
    while language.is_empty() && !ended && heard.len() < DETECT_AFTER {
        match audio.recv() {
            Ok(Live::Audio(samples)) => heard.extend(samples),
            Ok(Live::End) => ended = true,
            Err(_) => return Ok(()),
        }
    }
    if language.is_empty() {
        language = match packs.detect(&heard, &start.prefer) {
            Some(found) => found,
            None if ended => {
                say(json!({ "type": "final", "text": "", "language": "und" }));
                return Ok(());
            }
            None => start.prefer.first().cloned().unwrap_or_else(|| "en".into()),
        };
    }
    let models = packs.get(&language)?;
    let clock = Instant::now();
    let options = Options { clock: Some(Box::new(move || clock.elapsed().as_secs_f64())), ..Options::default() };
    let mut session = Session::new(&models, &language, options)?;
    let phrases: Vec<&str> = start.hotwords.iter().map(String::as_str).collect();
    if !phrases.is_empty() {
        session.set_context_phrases(&phrases, HOTWORD_SCORE);
    }
    let mut done: Vec<Word> = Vec::new();
    let mut last = String::new();
    let mut take = |events: Vec<Event>, done: &mut Vec<Word>| {
        let mut open: Option<Vec<Word>> = None;
        for event in events {
            match event {
                Event::Commit(words) => done.extend(words),
                Event::Replace(words) => *done = words,
                Event::Partial { open: words, tail } => open = Some([words, tail].concat()),
                Event::Eou { .. } => {}
            }
        }
        if let Some(open) = open {
            let text = text_of(&[done.as_slice(), &open].concat());
            if text != last {
                say(json!({ "type": "partial", "text": text }));
                last = text;
            }
        }
    };
    heard.splice(0..0, [0.0; HEAD]);
    take(session.push(&heard), &mut done);
    while !ended {
        let mut next = match audio.recv() {
            Ok(Live::Audio(samples)) => samples,
            Ok(Live::End) => break,
            Err(_) => return Ok(()),
        };
        // Whatever came meanwhile goes in one step.
        while let Ok(more) = audio.try_recv() {
            match more {
                Live::Audio(samples) => next.extend(samples),
                Live::End => ended = true,
            }
        }
        take(session.push(&next), &mut done);
    }
    take(session.push(&[0.0; TAIL]), &mut done);
    take(session.finish(), &mut done);
    say(json!({ "type": "final", "text": text_of(&done), "language": language }));
    Ok(())
}

async fn stream(State(app): State<Arc<App>>, upgrade: WebSocketUpgrade) -> Response {
    let Ok(place) = app.live.clone().try_acquire_owned() else { return refuse(StatusCode::SERVICE_UNAVAILABLE, "too many dictations at once") };
    upgrade.on_upgrade(move |socket| async move {
        live(app, socket).await;
        drop(place);
    })
}

async fn live(app: Arc<App>, socket: WebSocket) {
    let (mut out, mut input) = socket.split();
    let start = loop {
        match input.next().await {
            Some(Ok(Message::Text(text))) => match start_of(&text) {
                Some(start) => break start,
                None => return,
            },
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => {}
            _ => return,
        }
    };
    if !start.language.is_empty() && !app.packs.has(&start.language) {
        let _ = out.send(Message::Text(json!({ "type": "error", "code": "NO_MODEL" }).to_string().into())).await;
        return;
    }
    let (feed, audio) = mpsc::channel();
    let (say, mut said) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let worker = tokio::task::spawn_blocking(move || {
        if let Err(e) = dictate(&app.packs, start, audio, |v| drop(say.send(v))) {
            eprintln!("[live] {e}");
            let _ = say.send(json!({ "type": "error", "code": "ENGINE_FAILED" }));
        }
    });
    let mut total = 0;
    let mut feed = Some(feed);
    loop {
        tokio::select! {
            message = input.next(), if feed.is_some() => match message {
                Some(Ok(Message::Binary(bytes))) => {
                    let samples = audio::pcm16(&bytes);
                    total += samples.len();
                    let over = total > MAX_LIVE;
                    if let Some(f) = &feed { let _ = f.send(if over { Live::End } else { Live::Audio(samples) }); }
                    if over { feed = None; }
                }
                Some(Ok(Message::Text(text))) if text.contains("\"eos\"") => if let Some(f) = feed.take() { let _ = f.send(Live::End); },
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
            value = said.recv() => match value {
                Some(value) => {
                    let last = value["type"] != "partial";
                    if out.send(Message::Text(value.to_string().into())).await.is_err() || last { break; }
                }
                None => break,
            },
        }
    }
    drop(feed); // the client left: the session ends at its next read
    let _ = out.close().await;
    let _ = worker.await;
}

#[tokio::main]
async fn main() {
    let number = |key: &str, default: usize| std::env::var(key).ok().and_then(|v| v.parse().ok()).unwrap_or(default);
    let dirs: Vec<PathBuf> = std::env::var("TINYASR_MODELS").unwrap_or_else(|_| "/app/models:/models".into()).split(':').map(PathBuf::from).collect();
    let packs = Packs::open(&dirs, number("TINYASR_THREADS", 4), number("TINYASR_LOADED", 3)).unwrap_or_else(|e| {
        eprintln!("{e}");
        std::process::exit(1)
    });
    println!("languages: {}", packs.languages().join(" "));
    let warm = std::env::var("TINYASR_WARM").unwrap_or_else(|_| "ru".into());
    if let Err(Failed::NoModel(e) | Failed::Broken(e)) = recognize(&packs, &vec![0.0; SAMPLE_RATE as usize], &warm, &[], &[]) {
        eprintln!("{e}");
    }
    let app = Arc::new(App { packs, turns: Semaphore::new(number("TINYASR_TURNS", 2)), live: Arc::new(Semaphore::new(4)) });
    let routes = Router::new()
        .route("/health", get(|| async { Json(json!({ "ok": true })) }))
        .route("/v1/models", get(|State(app): State<Arc<App>>| async move {
            Json(json!({ "object": "list", "data": [{ "id": "tinyasr", "object": "model", "task": "automatic-speech-recognition", "language": app.packs.languages() }] }))
        }))
        .route("/v1/audio/transcriptions", post(transcriptions))
        .route("/v1/stream", get(stream))
        .layer(DefaultBodyLimit::max(MAX_BYTES))
        .with_state(app);
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", number("PORT", 8000) as u16)).await.expect("port");
    let stop = async {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("signal");
        tokio::select! { _ = term.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
    };
    tokio::select! { r = axum::serve(listener, routes) => r.expect("server"), _ = stop => {} }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn word(text: &str, join: bool) -> Word {
        Word { text: text.into(), start: 0.0, end: 0.0, join }
    }

    #[test]
    fn words_become_text() {
        assert_eq!(text_of(&[word("Привет,", false), word("мир.", false), word("\n\n", false), word("Дальше", false)]), "Привет, мир.\n\nДальше");
        assert_eq!(text_of(&[word("你", false), word("好", true)]), "你好");
        assert_eq!(text_of(&[]), "");
    }

    #[test]
    fn a_recording_gets_silence_and_loudness() {
        assert_eq!(prepared(&[0.1, -0.2], false)[HEAD - 1..], [0.0, 0.1, -0.2]);
        let out = prepared(&[0.1, -0.2], true);
        assert_eq!(out.len(), HEAD + 2 + TAIL);
        assert_eq!((out[HEAD - 1], out[HEAD + 2]), (0.0, 0.0));
        assert!((out[HEAD] - 0.4).abs() < 1e-6 && (out[HEAD + 1] + 0.8).abs() < 1e-6);
        assert!((prepared(&[0.001], true)[HEAD] - 0.01).abs() < 1e-6); // a near silence is not blown up to speech
    }

    #[test]
    fn a_start_is_read_or_refused() {
        let s = start_of(r#"{"type":"start","language":"auto","prefer":["ru-RU","en"],"hotwords":["Мила","x"," Горa "]}"#).unwrap();
        assert_eq!((s.language.as_str(), s.prefer, s.hotwords), ("", vec!["ru".to_string(), "en".into()], vec!["Мила".to_string(), "Горa".into()]));
        assert_eq!(start_of(r#"{"type":"start","language":"en-US"}"#).unwrap().language, "en");
        assert!(start_of(r#"{"type":"eos"}"#).is_none());
        assert!(start_of("nonsense").is_none());
    }
}
