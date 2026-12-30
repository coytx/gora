//! What Node.js does that shows up in paths, messages and stored values.
use serde_json::Value;
use std::io::{self, Read};
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;

/// `path.join` (POSIX): the parts joined, then `.`, `..` and repeated slashes resolved as text.
pub fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    let absolute = joined.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for part in joined.split('/') {
        match part {
            "" | "." => {}
            ".." if out.last().is_some_and(|last| *last != "..") => {
                out.pop();
            }
            ".." if absolute => {}
            _ => out.push(part),
        }
    }
    let mut path = out.join("/");
    if path.is_empty() && !absolute {
        path.push('.');
    }
    if !path.is_empty() && joined.ends_with('/') {
        path.push('/');
    }
    if absolute {
        path.insert(0, '/');
    }
    path
}

/// The message of a failed `fs` call: `ENOENT: no such file or directory, stat '/x'`.
pub fn fs_message(error: &io::Error, syscall: &str, path: Option<&Path>) -> String {
    let known = match error.kind() {
        io::ErrorKind::NotFound => Some(("ENOENT", "no such file or directory")),
        io::ErrorKind::PermissionDenied => Some(("EACCES", "permission denied")),
        io::ErrorKind::NotADirectory => Some(("ENOTDIR", "not a directory")),
        io::ErrorKind::IsADirectory => Some(("EISDIR", "illegal operation on a directory")),
        _ => None,
    };
    let Some((code, text)) = known else { return error.to_string() };
    match path {
        Some(path) => format!("{code}: {text}, {syscall} '{}'", path.display()),
        None => format!("{code}: {text}, {syscall}"),
    }
}

/// Opens for reading without waiting on a pipe or a device.
pub fn open_nonblocking(path: &Path, flags: rustix::fs::OFlags) -> io::Result<std::fs::File> {
    let flags = flags | rustix::fs::OFlags::NONBLOCK;
    std::fs::OpenOptions::new().read(true).custom_flags(flags.bits() as i32).open(path)
}

/// At most `max + 1` bytes of a plain file (links followed), so that the caller can tell "too large" without holding it all.
pub fn read_capped(path: &Path, max: usize) -> io::Result<Vec<u8>> {
    let file = open_nonblocking(path, rustix::fs::OFlags::empty())?;
    let meta = file.metadata()?;
    if meta.is_dir() {
        return Err(io::ErrorKind::IsADirectory.into());
    }
    if !meta.is_file() {
        return Err(io::Error::other("not a plain file"));
    }
    // sized up front: growing a picture's buffer step by step shows in the time
    let mut out = Vec::with_capacity(usize::try_from(meta.len()).map_or(max, |n| n.min(max)) + 1);
    file.take(max as u64 + 1).read_to_end(&mut out)?;
    Ok(out)
}

/// `Number(value)`; `None` stands for `undefined`.
pub fn to_number(value: Option<&Value>) -> f64 {
    match value {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => f64::from(u8::from(*b)),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => gora_canvas::js::number(s).unwrap_or(f64::NAN),
        Some(v @ Value::Array(_)) => gora_canvas::js::number(&gora_canvas::js::string(v)).unwrap_or(f64::NAN),
        Some(Value::Object(_)) => f64::NAN,
    }
}

/// `` `${value}` `` of a property that may be missing.
pub fn template(value: Option<&Value>) -> String {
    value.map_or_else(|| "undefined".into(), gora_canvas::js::string)
}

/// An array index key: `Object.entries` puts these first, ascending.
fn index_of(key: &str) -> Option<u32> {
    let plain = !key.is_empty() && key.len() <= 10 && (key.len() == 1 || !key.starts_with('0')) && key.bytes().all(|b| b.is_ascii_digit());
    plain.then(|| key.parse().ok()).flatten().filter(|n| *n != u32::MAX)
}

/// The entries of a map in `Object.entries` order.
pub fn entries<V>(map: &indexmap::IndexMap<String, V>) -> Vec<(&String, &V)> {
    let mut out: Vec<_> = map.iter().collect();
    out.sort_by_key(|(k, _)| index_of(k).map_or(u64::MAX, u64::from));
    out
}

/// `new Date(ms).toISOString()` for a time after 1970.
pub fn iso_date(ms: u64) -> String {
    let (seconds, millis) = (ms / 1000, ms % 1000);
    let (days, time) = (seconds / 86_400, seconds % 86_400);
    // civil-from-days, with the year starting in March
    let z = days as i64 + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}.{millis:03}Z", time / 3600, time / 60 % 60, time % 60)
}

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    bytes.iter().fold(String::with_capacity(bytes.len() * 2), |mut out, b| {
        let _ = write!(out, "{b:02x}");
        out
    })
}

pub fn sha256_hex(data: &[u8]) -> String {
    gora_files::hash::sha256_hex(data)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_like_node() {
        for (parts, out) in [(&["/a/b", "../c"][..], "/a/c"), (&["/a", ".."], "/"), (&["a", "../.."], ".."), (&["/a/", "b/"], "/a/b/"), (&["/a", "/b//./c"], "/a/b/c"), (&["", ""], "."), (&["/", ".."], "/")] {
            assert_eq!(join(parts), out, "{parts:?}");
        }
    }

    #[test]
    fn dates() {
        assert_eq!(iso_date(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(iso_date(1_798_200_000_123), "2026-12-25T12:00:00.123Z");
        assert_eq!(iso_date(951_825_599_999), "2000-02-29T11:59:59.999Z");
    }
}
