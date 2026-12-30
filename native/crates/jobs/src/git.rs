//! Running git (and other programs) with a time and output limit, and the two numbers git/worktree.ts and
//! git/status.ts took a process or a whole read per untracked file for.
use crate::control::Control;
use crate::error::{Error, Result};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};

pub struct Output {
    /// Exit code; `None` when a signal ended the program.
    pub code: Option<i32>,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
}

#[derive(Debug, Clone, Copy)]
pub struct RunLimits {
    pub timeout: Duration,
    pub max_output: usize,
}

impl Default for RunLimits {
    fn default() -> Self {
        Self { timeout: Duration::from_secs(120), max_output: 256 * 1024 * 1024 }
    }
}

fn drain(mut pipe: impl Read + Send + 'static, max: usize) -> std::thread::JoinHandle<(Vec<u8>, bool)> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut chunk = [0u8; 64 * 1024];
        let mut over = false;
        loop {
            match pipe.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) if out.len() + read > max => over = true,
                Ok(read) => out.extend_from_slice(&chunk[..read]),
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        (out, over)
    })
}

/// Runs a program to its end; it is killed on a timeout, on too much output and on cancel.
pub fn run(command: &mut Command, input: Option<Vec<u8>>, limits: RunLimits, control: &Control) -> Result<Output> {
    control.check()?;
    let name = command.get_program().to_string_lossy().into_owned();
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn()?;
    let stdin = child.stdin.take();
    // A program that exits without reading its input breaks the pipe: its exit code already says what happened.
    let writer = std::thread::spawn(move || {
        if let (Some(mut stdin), Some(input)) = (stdin, input) {
            let _ = stdin.write_all(&input);
        }
    });
    let stdout = child.stdout.take().map(|pipe| drain(pipe, limits.max_output));
    let stderr = child.stderr.take().map(|pipe| drain(pipe, limits.max_output));
    let deadline = Instant::now() + limits.timeout;
    let mut pause = Duration::from_micros(200);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if control.is_cancelled() || Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            control.check()?;
            return Err(Error::Other(format!("{name} took too long")));
        }
        std::thread::sleep(pause);
        pause = (pause * 2).min(Duration::from_millis(5));
    };
    let _ = writer.join();
    let collect = |handle: Option<std::thread::JoinHandle<(Vec<u8>, bool)>>| handle.and_then(|h| h.join().ok()).unwrap_or_default();
    let (stdout, out_over) = collect(stdout);
    let (stderr, err_over) = collect(stderr);
    if out_over || err_over {
        return Err(Error::Other(format!("{name} printed too much")));
    }
    Ok(Output { code: status.code(), stdout, stderr })
}

/// The text a program printed, when it exited with 0.
pub fn output_text(command: &mut Command, input: Option<Vec<u8>>, limits: RunLimits, control: &Control) -> Result<String> {
    let name = command.get_program().to_string_lossy().into_owned();
    let output = run(command, input, limits, control)?;
    if output.code != Some(0) {
        let message = String::from_utf8_lossy(&output.stderr);
        return Err(Error::Other(format!("{name} failed: {}", message.trim())));
    }
    Ok(crate::fsx::lossy(output.stdout))
}

pub fn git(cwd: &Path, args: &[&str]) -> Command {
    let mut command = Command::new("git");
    command.current_dir(cwd).args(args);
    command
}

/// The files `getWorktreeDiff` leaves out of a diff.
pub fn is_lock_file(file: &str) -> bool {
    file.ends_with(".lock")
        || file.contains("-lock.")
        || file.ends_with("package-lock.json")
        || file.ends_with("pnpm-lock.yaml")
        || file.ends_with("yarn.lock")
}

/// `git diff --no-index /dev/null <file>` of one file, as the TypeScript read it.
fn diff_one(worktree: &Path, file: &str, control: &Control) -> Result<Option<String>> {
    let output = run(&mut git(worktree, &["diff", "--no-color", "--no-index", "/dev/null", file]), None, RunLimits::default(), control)?;
    let mut text = crate::fsx::lossy(output.stdout);
    // simple-git rejects a non-zero exit only when something was printed to stderr, and then its message is
    // stdout followed by stderr; the TypeScript took the text from "diff --git" on.
    if output.code != Some(0) && !output.stderr.is_empty() {
        text.push_str(&String::from_utf8_lossy(&output.stderr));
        text = text.find("diff --git").map(|at| text[at..].to_owned()).unwrap_or_default();
    }
    Ok((!text.is_empty()).then_some(text))
}

/// All new-file patches at once: the files are marked "intent to add" in a throwaway empty index, and one
/// `git diff` prints them. `None` when that is not possible.
fn diff_batch(worktree: &Path, files: &[&str], control: &Control) -> Result<Option<Vec<String>>> {
    let index = std::env::temp_dir().join(format!("gora-untracked-{}", uuid::Uuid::new_v4()));
    let with_index = |mut command: Command| {
        command.env("GIT_INDEX_FILE", &index).env("GIT_LITERAL_PATHSPECS", "1");
        command
    };
    let mut list = Vec::new();
    for file in files {
        list.extend_from_slice(file.as_bytes());
        list.push(0);
    }
    let result = (|| -> Result<Option<Vec<String>>> {
        let mut add = with_index(git(worktree, &["add", "--intent-to-add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"]));
        if run(&mut add, Some(list), RunLimits::default(), control)?.code != Some(0) {
            return Ok(None);
        }
        let mut diff = with_index(git(worktree, &["diff", "--no-color", "--no-renames", "--ita-invisible-in-index"]));
        let output = run(&mut diff, None, RunLimits::default(), control)?;
        if output.code != Some(0) {
            return Ok(None);
        }
        let text = crate::fsx::lossy(output.stdout);
        let mut patches: Vec<String> = Vec::new();
        // A line of a file's content always begins with "+", so this only meets headers.
        for line in text.split_inclusive('\n') {
            if line.starts_with("diff --git ") || patches.is_empty() {
                patches.push(String::new());
            }
            if let Some(patch) = patches.last_mut() {
                patch.push_str(line);
            }
        }
        Ok((patches.len() == files.len()).then_some(patches))
    })();
    let _ = std::fs::remove_file(&index);
    result
}

/// The untracked part of `getWorktreeDiff`: `files` are git status's `not_added`, in its order.
pub fn untracked_diff(worktree: &Path, files: &[String], control: &Control) -> Result<String> {
    let wanted: Vec<&str> = files.iter().map(String::as_str).filter(|file| !is_lock_file(file)).collect();
    // A nested repository is listed as "dir/": it is not a file the index can hold.
    // git takes a name that begins with "-" for an option, so the TypeScript never showed such a file; kept.
    let plain: Vec<&str> = wanted.iter().copied().filter(|file| !file.ends_with('/') && !file.starts_with('-')).collect();
    let sorted = plain.windows(2).all(|pair| pair[0].as_bytes() < pair[1].as_bytes());
    let batch = if plain.len() > 1 && sorted { diff_batch(worktree, &plain, control)? } else { None };
    let mut patches = Vec::new();
    match batch {
        Some(batch) => {
            let mut batch = batch.into_iter();
            for file in &wanted {
                if file.ends_with('/') || file.starts_with('-') {
                    patches.extend(diff_one(worktree, file, control)?);
                } else {
                    patches.extend(batch.next());
                }
            }
        }
        None => {
            for file in &wanted {
                patches.extend(diff_one(worktree, file, control)?);
            }
        }
    }
    Ok(patches.join("\n"))
}

/// Largest file whose lines are counted.
const MAX_LINE_COUNT_SIZE: u64 = 1024 * 1024;

/// (worktree, file) -> what the file was when counted, and the count.
type Known = HashMap<(String, String), (u128, u64, u64)>;

/// Line counts of untracked files, so an unchanged file is not read again on every status.
#[derive(Default)]
pub struct LineCounts {
    known: Mutex<Known>,
}

impl LineCounts {
    /// `additions` of each untracked file; `None` for one that is too large, outside the worktree or unreadable.
    /// The caller has already checked that the worktree is a registered one (`secureFs`).
    pub fn count(&self, worktree: &Path, files: &[String], control: &Control) -> Result<Vec<Option<u64>>> {
        let real = std::fs::canonicalize(worktree)?;
        let mut turn = control.turn()?;
        let mut out = Vec::with_capacity(files.len());
        for file in files {
            turn.step()?;
            out.push(self.one(worktree, &real, file));
        }
        Ok(out)
    }

    fn one(&self, worktree: &Path, real: &Path, file: &str) -> Option<u64> {
        if Path::new(file).is_absolute() {
            return None;
        }
        let normalized = gora_files::jsutil::normalize(file);
        if normalized == "." || normalized.split('/').any(|part| part == "..") {
            return None;
        }
        // Where the file really is (links followed) must be inside the worktree.
        let path = std::fs::canonicalize(worktree.join(&normalized)).ok()?;
        if !path.starts_with(real) {
            return None;
        }
        let info = std::fs::metadata(&path).ok()?;
        if info.len() > MAX_LINE_COUNT_SIZE || !info.is_file() {
            return None;
        }
        let modified = info.modified().ok()?.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos();
        let key = (worktree.to_string_lossy().into_owned(), file.to_owned());
        let mut known = self.known.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(&(stamp, size, lines)) = known.get(&key)
            && stamp == modified
            && size == info.len()
        {
            return Some(lines);
        }
        let content = std::fs::read(&path).ok()?;
        let lines = content.iter().filter(|b| **b == b'\n').count() as u64 + 1;
        if known.len() >= 5_000 {
            known.clear();
        }
        known.insert(key, (modified, info.len(), lines));
        Some(lines)
    }
}
