//! `JSON.parse` that yields the canonical tree: borrowed where the input already is what `JSON.stringify` would write.

use super::{JsStr, Member, Node};
use std::borrow::Cow;
use std::collections::HashMap;

/// Deeper nesting is refused. JavaScript itself fails to stringify a few thousand levels.
pub const MAX_DEPTH: usize = 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ParseError {
    pub at: usize,
}

impl std::fmt::Display for ParseError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "not readable as JSON at byte {}", self.at)
    }
}
impl std::error::Error for ParseError {}

pub fn parse(input: &str) -> Result<Node<'_>, ParseError> {
    let mut parser = Parser { text: input, at: 0 };
    let node = parser.value(0)?;
    parser.space();
    if parser.at == input.len() { Ok(node) } else { parser.fail() }
}

struct Parser<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Parser<'a> {
    fn fail<T>(&self) -> Result<T, ParseError> {
        Err(ParseError { at: self.at })
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, byte: u8) -> Result<(), ParseError> {
        if self.peek() == Some(byte) {
            self.at += 1;
            Ok(())
        } else {
            self.fail()
        }
    }

    fn word(&mut self, word: &str, node: Node<'a>) -> Result<Node<'a>, ParseError> {
        if self.text.as_bytes()[self.at..].starts_with(word.as_bytes()) {
            self.at += word.len();
            Ok(node)
        } else {
            self.fail()
        }
    }

    fn value(&mut self, depth: usize) -> Result<Node<'a>, ParseError> {
        self.space();
        match self.peek() {
            Some(b'"') => Ok(Node::Str(self.string()?)),
            Some(b'{') if depth < MAX_DEPTH => self.object(depth + 1),
            Some(b'[') if depth < MAX_DEPTH => self.array(depth + 1),
            Some(b't') => self.word("true", Node::Bool(true)),
            Some(b'f') => self.word("false", Node::Bool(false)),
            Some(b'n') => self.word("null", Node::Null),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => self.fail(),
        }
    }

    fn array(&mut self, depth: usize) -> Result<Node<'a>, ParseError> {
        self.at += 1;
        let mut items = Vec::new();
        self.space();
        if self.peek() == Some(b']') {
            self.at += 1;
            return Ok(Node::Arr(items));
        }
        loop {
            items.push(self.value(depth)?);
            self.space();
            match self.peek() {
                Some(b',') => self.at += 1,
                Some(b']') => {
                    self.at += 1;
                    return Ok(Node::Arr(items));
                }
                _ => return self.fail(),
            }
        }
    }

    fn object(&mut self, depth: usize) -> Result<Node<'a>, ParseError> {
        self.at += 1;
        let mut members: Vec<Member<'a>> = Vec::new();
        self.space();
        if self.peek() == Some(b'}') {
            self.at += 1;
            return Ok(Node::Obj(members));
        }
        loop {
            self.space();
            if self.peek() != Some(b'"') {
                return self.fail();
            }
            let key = self.string()?;
            self.space();
            self.eat(b':')?;
            let value = self.value(depth)?;
            members.push(Member { key, value });
            self.space();
            match self.peek() {
                Some(b',') => self.at += 1,
                Some(b'}') => {
                    self.at += 1;
                    return Ok(Node::Obj(object_order(members)));
                }
                _ => return self.fail(),
            }
        }
    }

    fn number(&mut self) -> Result<Node<'a>, ParseError> {
        let start = self.at;
        if self.peek() == Some(b'-') {
            self.at += 1;
        }
        match self.peek() {
            Some(b'0') => self.at += 1,
            Some(b'1'..=b'9') => self.digits()?,
            _ => return self.fail(),
        }
        let mut integer = true;
        if self.peek() == Some(b'.') {
            integer = false;
            self.at += 1;
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            integer = false;
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            self.digits()?;
        }
        let text = &self.text[start..self.at];
        // Up to 15 digits a whole number is written back as it was read.
        if integer && text.len() <= 15 && text != "-0" {
            return Ok(Node::Num(Cow::Borrowed(text)));
        }
        let Ok(value) = text.parse::<f64>() else { return self.fail() };
        if !value.is_finite() {
            return Ok(Node::Null);
        }
        let canonical = gora_jsval::number_to_string(value);
        Ok(Node::Num(if canonical == text { Cow::Borrowed(text) } else { Cow::Owned(canonical) }))
    }

    fn digits(&mut self) -> Result<(), ParseError> {
        let start = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        if self.at == start { self.fail() } else { Ok(()) }
    }

    /// Advances to the next `"`, `\` or control byte.
    fn plain_run(&mut self) {
        const ONES: u64 = u64::from_ne_bytes([1; 8]);
        const HIGH: u64 = ONES << 7;
        let bytes = self.text.as_bytes();
        // Eight bytes at a time: tool outputs are long.
        while let Some(chunk) = bytes.get(self.at..self.at + 8) {
            let Ok(chunk) = <[u8; 8]>::try_from(chunk) else { break };
            let v = u64::from_le_bytes(chunk);
            let zero = |x: u64| x.wrapping_sub(ONES) & !x & HIGH;
            let control = v.wrapping_sub(ONES * 0x20) & !v & HIGH;
            let hit = zero(v ^ (ONES * u64::from(b'"'))) | zero(v ^ (ONES * u64::from(b'\\'))) | control;
            if hit != 0 {
                // The lowest flagged byte is exact; flags above it may be borrow noise.
                self.at += (hit.trailing_zeros() / 8) as usize;
                return;
            }
            self.at += 8;
        }
        while let Some(&b) = bytes.get(self.at) {
            if b == b'"' || b == b'\\' || b < 0x20 {
                break;
            }
            self.at += 1;
        }
    }

    fn string(&mut self) -> Result<JsStr<'a>, ParseError> {
        self.at += 1;
        let start = self.at;
        // Set once an escape is not the one JSON.stringify writes; `copied` is where the input was taken up to.
        let mut rewritten: Option<String> = None;
        let mut copied = start;
        loop {
            self.plain_run();
            match self.peek() {
                Some(b'"') => break,
                Some(b'\\') => {
                    let escape_at = self.at;
                    let (unit, canonical) = self.escape()?;
                    if !canonical {
                        let out = rewritten.get_or_insert_default();
                        out.push_str(&self.text[copied..escape_at]);
                        super::text::push_code(out, unit);
                        copied = self.at;
                    }
                }
                _ => return self.fail(),
            }
        }
        let end = self.at;
        self.at += 1;
        Ok(JsStr::from_canonical(match rewritten {
            None => Cow::Borrowed(&self.text[start..end]),
            Some(mut out) => {
                out.push_str(&self.text[copied..end]);
                Cow::Owned(out)
            }
        }))
    }

    fn hex4(&self, at: usize) -> Option<u32> {
        let hex = self.text.as_bytes().get(at..at + 4)?;
        hex.iter().try_fold(0, |n, &b| Some(n * 16 + (b as char).to_digit(16)?))
    }

    /// One escape at `\`: the code point (or lone surrogate) and whether it is written canonically.
    fn escape(&mut self) -> Result<(u32, bool), ParseError> {
        let Some(kind) = self.text.as_bytes().get(self.at + 1).copied() else { return self.fail() };
        let simple = match kind {
            b'"' => Some((u32::from(b'"'), true)),
            b'\\' => Some((u32::from(b'\\'), true)),
            b'/' => Some((u32::from(b'/'), false)),
            b'b' => Some((8, true)),
            b'f' => Some((12, true)),
            b'n' => Some((10, true)),
            b'r' => Some((13, true)),
            b't' => Some((9, true)),
            b'u' => None,
            _ => return self.fail(),
        };
        if let Some(found) = simple {
            self.at += 2;
            return Ok(found);
        }
        let Some(unit) = self.hex4(self.at + 2) else { return self.fail() };
        let digits = &self.text.as_bytes()[self.at + 2..self.at + 6];
        let lower = !digits.iter().any(u8::is_ascii_uppercase);
        self.at += 6;
        if (0xD800..0xDC00).contains(&unit)
            && self.text.as_bytes()[self.at..].starts_with(b"\\u")
            && let Some(low) = self.hex4(self.at + 2).filter(|low| (0xDC00..0xE000).contains(low))
        {
            self.at += 6;
            // A pair is written as the character itself.
            return Ok((0x10000 + ((unit - 0xD800) << 10) + (low - 0xDC00), false));
        }
        let canonical = lower && ((unit < 0x20 && !matches!(unit, 8 | 9 | 10 | 12 | 13)) || (0xD800..0xE000).contains(&unit));
        Ok((unit, canonical))
    }
}

/// Repeated keys keep their first place and last value; array-index keys go first, ascending.
fn object_order(mut members: Vec<Member<'_>>) -> Vec<Member<'_>> {
    let repeated = if members.len() <= 24 {
        members.iter().enumerate().any(|(i, m)| members[..i].iter().any(|o| o.key == m.key))
    } else {
        let mut seen = std::collections::HashSet::with_capacity(members.len());
        !members.iter().all(|m| seen.insert(m.key.raw()))
    };
    if repeated {
        let mut at: HashMap<String, usize> = HashMap::with_capacity(members.len());
        let mut out: Vec<Member<'_>> = Vec::with_capacity(members.len());
        for member in members {
            match at.get(member.key.raw()) {
                Some(&i) => out[i].value = member.value,
                None => {
                    at.insert(member.key.raw().to_owned(), out.len());
                    out.push(member);
                }
            }
        }
        members = out;
    }
    if members.iter().any(|m| array_index(m.key.raw()).is_some()) {
        members.sort_by_key(|m| array_index(m.key.raw()).map_or(u64::MAX, u64::from));
    }
    members
}

fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || key.len() > 10 || (key.len() > 1 && key.starts_with('0')) || !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    key.parse::<u32>().ok().filter(|n| *n != u32::MAX)
}
