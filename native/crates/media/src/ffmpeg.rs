//! The one ffmpeg run of the canvas (`media-process/ffmpeg.ts`): a picture scaled down and packed as WebP. Arguments as an array,
//! never a shell; only file and pipe protocols; a time limit; at most two processes at once.
use crate::media_import::{MAX_SIDE, Transcoder};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex, PoisonError};
use std::time::{Duration, Instant};

const SLOTS: u64 = 2;
const THREADS: &str = "2";
const STDERR_BYTES: usize = 16 * 1024 * 1024;

/// `(tickets given, jobs finished)`: a waiter goes when its ticket is within [`SLOTS`] of the finished ones, in the order asked.
static QUEUE: (Mutex<(u64, u64)>, Condvar) = (Mutex::new((0, 0)), Condvar::new());

struct Slot;

impl Slot {
    fn take() -> Slot {
        // two counters: consistent across a panic
        let mut state = QUEUE.0.lock().unwrap_or_else(PoisonError::into_inner);
        let ticket = state.0;
        state.0 += 1;
        while ticket >= state.1 + SLOTS {
            state = QUEUE.1.wait(state).unwrap_or_else(PoisonError::into_inner);
        }
        Slot
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        QUEUE.0.lock().unwrap_or_else(PoisonError::into_inner).1 += 1;
        QUEUE.1.notify_all();
    }
}

#[derive(Clone, Debug)]
pub struct Ffmpeg {
    pub binary: PathBuf,
    pub timeout: Duration,
}

impl Default for Ffmpeg {
    fn default() -> Self {
        Ffmpeg { binary: "ffmpeg".into(), timeout: Duration::from_secs(30) }
    }
}

/// The last `max` UTF-16 units of the trimmed text, with a mark when cut.
fn tail(text: &str, max: usize) -> String {
    let flat = gora_canvas::js::trim(text);
    let total = gora_jsval::js_len(flat);
    if total <= max {
        return flat.to_string();
    }
    let mut skipped = 0;
    let from = flat.char_indices().find(|(_, c)| {
        let enough = skipped >= total - max;
        skipped += c.len_utf16();
        enough
    });
    format!("…{}", from.map_or("", |(at, _)| &flat[at..]))
}

fn arguments(input: &Path, output: &Path) -> Vec<std::ffi::OsString> {
    let scale = format!("scale='min({MAX_SIDE},iw)':'min({MAX_SIDE},ih)':force_original_aspect_ratio=decrease");
    let mut args: Vec<std::ffi::OsString> = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file,pipe", "-i"].map(Into::into).into();
    args.push(input.into());
    args.extend(["-vf", &scale, "-frames:v", "1", "-c:v", "libwebp", "-quality", "86", "-threads", THREADS].map(Into::into));
    args.push(output.into());
    args
}

impl Transcoder for Ffmpeg {
    fn to_webp(&self, input: &Path, output: &Path) -> Result<(), String> {
        let _slot = Slot::take();
        let args = arguments(input, output);
        let mut child = Command::new(&self.binary).args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped()).spawn().map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound { "ffmpeg is not installed on this machine".to_string() } else { format!("ffmpeg failed: {e}") }
        })?;
        let stderr = child.stderr.take();
        let reader = std::thread::spawn(move || {
            let mut kept = Vec::new();
            if let Some(mut pipe) = stderr {
                let _ = (&mut pipe).take(STDERR_BYTES as u64).read_to_end(&mut kept);
                // the rest is drained so that a talkative run is not stuck on a full pipe
                let _ = std::io::copy(&mut pipe, &mut std::io::sink());
            }
            kept
        });
        let started = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if started.elapsed() < self.timeout => std::thread::sleep(Duration::from_millis(5)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
            }
        };
        let said = String::from_utf8_lossy(&reader.join().unwrap_or_default()).into_owned();
        match status {
            Some(status) if status.success() => Ok(()),
            None => Err(format!("ffmpeg did not finish in {} s and was stopped", (self.timeout.as_secs_f64()).round())),
            Some(_) => {
                let mut why = tail(&said, 600);
                if why.is_empty() {
                    let line: Vec<_> = args.iter().map(|a| a.to_string_lossy()).collect();
                    why = format!("Command failed: ffmpeg {}\n", line.join(" "));
                }
                Err(format!("ffmpeg failed: {why}"))
            }
        }
    }
}
