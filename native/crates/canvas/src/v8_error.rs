//! The message `JSON.parse` of the server's Node (V8 12.4) throws: it is part of what a v1 frame reports.

const CONTEXT: usize = 10;

enum Fail {
    /// The token at this position is wrong; the message depends on what it is.
    Token(usize),
    /// A fixed message at a position.
    At(&'static str, usize),
    /// The input ended where a value was wanted.
    End,
}

fn space(c: u16) -> bool {
    matches!(c, 0x20 | 0x09 | 0x0a | 0x0d)
}

fn digit(c: Option<&u16>) -> bool {
    c.is_some_and(|&c| (0x30..=0x39).contains(&c))
}

struct Scan<'a> {
    s: &'a [u16],
    i: usize,
}

impl Scan<'_> {
    fn peek(&mut self) -> Option<u16> {
        while self.s.get(self.i).is_some_and(|&c| space(c)) {
            self.i += 1;
        }
        self.s.get(self.i).copied()
    }

    fn is(&self, c: u8) -> bool {
        self.s.get(self.i) == Some(&u16::from(c))
    }

    fn expect(&mut self, c: u8, message: &'static str) -> Result<(), Fail> {
        if self.peek() != Some(u16::from(c)) {
            return Err(Fail::At(message, self.i));
        }
        self.i += 1;
        Ok(())
    }

    /// From the opening quote to past the closing one.
    fn string(&mut self) -> Result<(), Fail> {
        self.i += 1;
        loop {
            let Some(&c) = self.s.get(self.i) else { return Err(Fail::At("Unterminated string", self.i)) };
            match c {
                0x22 => {
                    self.i += 1;
                    return Ok(());
                }
                0x5c => {
                    self.i += 1;
                    match self.s.get(self.i).map(|&c| char::from_u32(c.into()).unwrap_or('?')) {
                        None => return Err(Fail::End),
                        Some('"' | '\\' | '/' | 'b' | 'f' | 'n' | 'r' | 't') => self.i += 1,
                        Some('u') => {
                            self.i += 1;
                            for _ in 0..4 {
                                if !self.s.get(self.i).is_some_and(|&c| c < 128 && (c as u8).is_ascii_hexdigit()) {
                                    return Err(Fail::At("Bad Unicode escape", self.i));
                                }
                                self.i += 1;
                            }
                        }
                        Some(_) => return Err(Fail::At("Bad escaped character", self.i)),
                    }
                }
                c if c < 0x20 => return Err(Fail::At("Bad control character in string literal", self.i)),
                _ => self.i += 1,
            }
        }
    }

    fn digits(&mut self) {
        while digit(self.s.get(self.i)) {
            self.i += 1;
        }
    }

    fn number(&mut self) -> Result<(), Fail> {
        if self.is(b'-') {
            self.i += 1;
            if !digit(self.s.get(self.i)) {
                return Err(Fail::At("No number after minus sign", self.i));
            }
        }
        if self.is(b'0') {
            self.i += 1;
            if digit(self.s.get(self.i)) {
                return Err(Fail::Token(self.i));
            }
        } else {
            self.digits();
        }
        if self.is(b'.') {
            self.i += 1;
            if !digit(self.s.get(self.i)) {
                return Err(Fail::At("Unterminated fractional number", self.i));
            }
            self.digits();
        }
        if self.is(b'e') || self.is(b'E') {
            self.i += 1;
            if self.is(b'+') || self.is(b'-') {
                self.i += 1;
            }
            if !digit(self.s.get(self.i)) {
                return Err(Fail::At("Exponent part is missing a number", self.i));
            }
            self.digits();
        }
        Ok(())
    }

    fn literal(&mut self, word: &str) -> Result<(), Fail> {
        for c in word.bytes() {
            match self.s.get(self.i) {
                None => return Err(Fail::End),
                Some(&x) if x == u16::from(c) => self.i += 1,
                Some(_) => return Err(Fail::Token(self.i)),
            }
        }
        Ok(())
    }

    /// Walks one value without recursion.
    fn value(&mut self) -> Result<(), Fail> {
        // open containers: true is an object
        let mut open: Vec<bool> = Vec::new();
        loop {
            match self.peek().map(|c| char::from_u32(c.into()).unwrap_or('?')) {
                None => return Err(Fail::End),
                Some('"') => self.string()?,
                Some('-' | '0'..='9') => self.number()?,
                Some('t') => self.literal("true")?,
                Some('f') => self.literal("false")?,
                Some('n') => self.literal("null")?,
                Some('[') => {
                    self.i += 1;
                    if self.peek() == Some(u16::from(b']')) {
                        self.i += 1;
                    } else {
                        open.push(false);
                        continue;
                    }
                }
                Some('{') => {
                    self.i += 1;
                    if self.peek() == Some(u16::from(b'}')) {
                        self.i += 1;
                    } else {
                        self.property("Expected property name or '}'")?;
                        open.push(true);
                        continue;
                    }
                }
                Some(_) => return Err(Fail::Token(self.i)),
            }
            loop {
                let Some(&object) = open.last() else { return Ok(()) };
                let close = if object { b'}' } else { b']' };
                if self.peek() == Some(u16::from(b',')) {
                    self.i += 1;
                    if object {
                        self.property("Expected double-quoted property name")?;
                    }
                    break;
                }
                self.expect(close, if object { "Expected ',' or '}' after property value" } else { "Expected ',' or ']' after array element" })?;
                open.pop();
            }
        }
    }

    fn property(&mut self, message: &'static str) -> Result<(), Fail> {
        if self.peek() != Some(u16::from(b'"')) {
            return Err(Fail::At(message, self.i));
        }
        self.string()?;
        self.expect(b':', "Expected ':' after property name")
    }
}

/// Line and column (1-based) of a position.
fn location(s: &[u16], pos: usize) -> (usize, usize) {
    let (mut line, mut start, mut i) = (1, 0, 0);
    while i < pos.min(s.len()) {
        if s[i] == 0x0d && i + 1 < pos && s.get(i + 1) == Some(&0x0a) {
            i += 1;
        }
        if s[i] == 0x0a || s[i] == 0x0d {
            line += 1;
            start = i + 1;
        }
        i += 1;
    }
    (line, pos - start + 1)
}

const AFTER_JSON: &str = "Unexpected non-whitespace character after JSON";

fn positioned(message: &str, s: &[u16], pos: usize) -> String {
    let (line, column) = location(s, pos);
    // that one message names JSON itself
    let place = if message == AFTER_JSON { "at" } else { "in JSON at" };
    format!("{message} {place} position {pos} (line {line} column {column})")
}

fn token_message(text: &str, s: &[u16], pos: usize) -> String {
    let Some(&c) = s.get(pos) else { return "Unexpected end of JSON input".into() };
    match c {
        0x22 => return positioned("Unexpected string", s, pos),
        0x2d | 0x30..=0x39 => return positioned("Unexpected number", s, pos),
        _ => {}
    }
    let special = match text {
        "NaN" | "Infinity" | "undefined" => pos == 0,
        "[object Object]" => pos == 1,
        _ => false,
    };
    if special {
        return format!("\"{text}\" is not valid JSON");
    }
    // half a surrogate pair travels as its carrier (see `crate::json`)
    let part = |from: usize, to: usize| -> String {
        char::decode_utf16(s[from..to].iter().copied())
            .map(|c| c.unwrap_or_else(|e| char::from_u32(0xF0000 + u32::from(e.unpaired_surrogate()) - 0xD800).unwrap_or(char::REPLACEMENT_CHARACTER)))
            .collect()
    };
    let token = part(pos, pos + 1);
    let n = s.len();
    let context = if n < CONTEXT * 2 + 1 {
        format!("\"{text}\"")
    } else if pos < CONTEXT {
        format!("\"{}\"...", part(0, pos + CONTEXT))
    } else if pos < n - CONTEXT {
        format!("...\"{}\"...", part(pos - CONTEXT, pos + CONTEXT))
    } else {
        format!("...\"{}\"", part(pos - CONTEXT, n))
    };
    format!("Unexpected token '{token}', {context} is not valid JSON")
}

/// The message for a text `JSON.parse` refuses; `None` when the syntax is fine.
pub(crate) fn json_error(text: &str) -> Option<String> {
    let s: Vec<u16> = text.encode_utf16().collect();
    let mut scan = Scan { s: &s, i: 0 };
    let result = scan.value().and_then(|()| match scan.peek() {
        None => Ok(()),
        Some(_) => Err(Fail::At(AFTER_JSON, scan.i)),
    });
    Some(match result.err()? {
        Fail::End => "Unexpected end of JSON input".into(),
        Fail::At(message, pos) => positioned(message, &s, pos),
        Fail::Token(pos) => token_message(text, &s, pos),
    })
}
