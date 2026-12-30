//! Frames between the Node server and `gora-core`, over the child's stdin and stdout.
//!
//! A frame is `u32 LE head length | u32 LE body length | head (JSON) | body (raw bytes)`. The body carries what Node should hand on
//! without parsing: ready JSON, pictures, file parts.
//!
//! Calls go both ways over the same pipes: while a `call` runs, the service may ask Node with `host`, answered by `hostOk` or
//! `hostErr`. Each side numbers its own calls.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, Read, Write};

pub const VERSION: u32 = 2;
pub const MAX_HEAD: u32 = 64 << 20;
pub const MAX_BODY: u32 = 512 << 20;

#[derive(Debug, Deserialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Incoming {
    /// A call: answered exactly once, unless it is cancelled first. `u` is set when Node makes it while it handles the host
    /// call of that number.
    Call { id: u64, m: String, #[serde(default)] p: Value, #[serde(default)] u: Option<u64> },
    /// Node no longer wants the answer.
    Cancel { id: u64 },
    /// The answer to a `host` call; bytes are in the body.
    #[serde(rename = "hostOk")]
    HostOk { id: u64, #[serde(default)] r: Value },
    #[serde(rename = "hostErr")]
    HostErr { id: u64, code: String, message: String },
}

#[derive(Debug, Serialize)]
#[serde(tag = "t", rename_all = "lowercase")]
pub enum Outgoing<'a> {
    Hello { version: u32, build: &'a str },
    Ok { id: u64, r: &'a Value },
    /// `code` is for the program, `message` for the reader.
    Err { id: u64, code: &'a str, message: &'a str },
    Event { name: &'a str, p: &'a Value },
    /// A service asks Node: the handler registered under `m` answers. `of` is the call of Node it belongs to.
    Host { id: u64, m: &'a str, p: &'a Value, of: Option<u64> },
    /// The answer of the `host` call is no longer wanted.
    #[serde(rename = "hostCancel")]
    HostCancel { id: u64 },
}

pub fn write_frame(out: &mut impl Write, head: &Outgoing<'_>, body: &[u8]) -> io::Result<()> {
    let head = lone_surrogates(serde_json::to_vec(head)?);
    let (head_len, body_len) = (len32(head.len(), MAX_HEAD)?, len32(body.len(), MAX_BODY)?);
    out.write_all(&head_len.to_le_bytes())?;
    out.write_all(&body_len.to_le_bytes())?;
    out.write_all(&head)?;
    out.write_all(body)?;
    out.flush()
}

/// The next frame, or `None` when the other side closed between two frames.
pub fn read_frame(input: &mut impl Read) -> io::Result<Option<(Incoming, Vec<u8>)>> {
    let mut lens = [0u8; 8];
    let mut got = 0;
    while got < lens.len() {
        match input.read(&mut lens[got..]) {
            Ok(0) if got == 0 => return Ok(None),
            Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    let head_len = u32::from_le_bytes(lens[..4].try_into().unwrap());
    let body_len = u32::from_le_bytes(lens[4..].try_into().unwrap());
    if head_len > MAX_HEAD || body_len > MAX_BODY {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "a frame over the size limit"));
    }
    let mut head = vec![0; head_len as usize];
    input.read_exact(&mut head)?;
    let mut body = vec![0; body_len as usize];
    input.read_exact(&mut body)?;
    Ok(Some((serde_json::from_slice(&head)?, body)))
}

/// Rust strings cannot hold half of a surrogate pair, so the reading side carries it as a character of plane 15
/// (`gora_canvas::json`); here it becomes its escape again, or a name or a path would come back changed.
fn lone_surrogates(head: Vec<u8>) -> Vec<u8> {
    // every carrier starts with these two bytes
    if !head.windows(2).any(|w| w == [0xF3, 0xB0]) {
        return head;
    }
    let mut out = Vec::with_capacity(head.len() + 16);
    let mut i = 0;
    while i < head.len() {
        if let [0xF3, 0xB0, c @ 0x80..=0x9F, d @ 0x80..=0xBF, ..] = head[i..] {
            let unit = 0xD800 + (u32::from(c & 0x3F) << 6) + u32::from(d & 0x3F);
            out.extend(format!("\\u{unit:04x}").bytes());
            i += 4;
        } else {
            out.push(head[i]);
            i += 1;
        }
    }
    out
}

fn len32(len: usize, max: u32) -> io::Result<u32> {
    u32::try_from(len).ok().filter(|n| *n <= max).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "a frame over the size limit"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_carried_half_leaves_as_its_escape() {
        let value = Value::String("a\u{F003D}b\u{F07FF}\u{F0900}".into());
        let mut bytes = Vec::new();
        write_frame(&mut bytes, &Outgoing::Ok { id: 1, r: &value }, &[]).unwrap();
        let head = std::str::from_utf8(&bytes[8..]).unwrap();
        assert_eq!(head, "{\"t\":\"ok\",\"id\":1,\"r\":\"a\\ud83db\\udfff\u{F0900}\"}");
    }

    #[test]
    fn reads_calls_and_a_clean_end() {
        let head = br#"{"t":"call","id":7,"m":"ping","p":{"a":1}}"#;
        let mut bytes = Vec::new();
        bytes.extend((head.len() as u32).to_le_bytes());
        bytes.extend(3u32.to_le_bytes());
        bytes.extend(head);
        bytes.extend(b"abc");
        let mut input = bytes.as_slice();
        let (call, body) = read_frame(&mut input).unwrap().unwrap();
        assert!(matches!(call, Incoming::Call { id: 7, ref m, .. } if m == "ping"));
        assert_eq!(body, b"abc");
        assert!(read_frame(&mut input).unwrap().is_none());
        assert!(read_frame(&mut &bytes[..5]).is_err());
    }
}
