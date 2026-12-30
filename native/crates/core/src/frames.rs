//! Reading the frames of `gora_proto`, with the head parsed as JavaScript writes it: `JSON.stringify` may send half of a
//! surrogate pair, which plain serde refuses, and one bad head must not end the process.
use gora_proto::{Incoming, MAX_BODY, MAX_HEAD};
use std::io::{self, Read};

pub enum Frame {
    Good(Incoming),
    /// `host`: the id numbers a call of ours (the answer to it cannot be read), not one of Node's.
    Bad { id: Option<u64>, host: bool, message: String },
}

/// The next frame, or `None` when the other side closed between two frames.
pub fn read(input: &mut impl Read) -> io::Result<Option<(Frame, Vec<u8>)>> {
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
    let [a, b, c, d, e, f, g, h] = lens;
    let (head_len, body_len) = (u32::from_le_bytes([a, b, c, d]), u32::from_le_bytes([e, f, g, h]));
    if head_len > MAX_HEAD || body_len > MAX_BODY {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "a frame over the size limit"));
    }
    let head = exactly(input, head_len)?;
    let body = exactly(input, body_len)?;
    Ok(Some((parse(&head), body)))
}

/// Grows with what arrives, so a wrong length does not reserve its whole size.
fn exactly(input: &mut impl Read, len: u32) -> io::Result<Vec<u8>> {
    let mut out = Vec::with_capacity(len.min(1 << 20) as usize);
    input.take(u64::from(len)).read_to_end(&mut out)?;
    if out.len() != len as usize {
        return Err(io::ErrorKind::UnexpectedEof.into());
    }
    Ok(out)
}

fn parse(head: &[u8]) -> Frame {
    let value = std::str::from_utf8(head).ok().and_then(gora_canvas::json::parse);
    let id = value.as_ref().and_then(|v| v.get("id")).and_then(serde_json::Value::as_u64);
    let host = value.as_ref().and_then(|v| v.get("t")).and_then(serde_json::Value::as_str).is_some_and(|t| t.starts_with("host"));
    match value.map(serde_json::from_value::<Incoming>) {
        Some(Ok(frame)) => Frame::Good(frame),
        Some(Err(e)) => Frame::Bad { id, host, message: e.to_string() },
        None => {
            let message = "the head is not JSON, or nests too deep".to_string();
            match (leading_id(head, br#"{"t":"call","id":"#), leading_id(head, br#"{"t":"hostOk","id":"#)) {
                (None, Some(id)) => Frame::Bad { id: Some(id), host: true, message },
                (id, _) => Frame::Bad { id, host: false, message },
            }
        }
    }
}

/// The id of a head that cannot be parsed, as Node writes it (before the parameters), so that the call is still answered.
fn leading_id(head: &[u8], start: &[u8]) -> Option<u64> {
    let start = head.strip_prefix(start)?;
    let digits = start.iter().take_while(|b| b.is_ascii_digit()).count();
    std::str::from_utf8(&start[..digits]).ok()?.parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bytes(head: &str) -> Vec<u8> {
        let mut out = (head.len() as u32).to_le_bytes().to_vec();
        out.extend(0u32.to_le_bytes());
        out.extend(head.as_bytes());
        out
    }

    #[test]
    fn half_a_pair_and_a_bad_head() {
        let mut input = bytes(r#"{"t":"call","id":3,"m":"ping","p":{"name":"a\ud83d"}}"#);
        input.extend(bytes(r#"{"t":"nope","id":4}"#));
        let mut input = input.as_slice();
        assert!(matches!(read(&mut input).unwrap().unwrap().0, Frame::Good(Incoming::Call { id: 3, .. })));
        assert!(matches!(read(&mut input).unwrap().unwrap().0, Frame::Bad { id: Some(4), host: false, .. }));
        assert!(read(&mut input).unwrap().is_none());
    }
}
