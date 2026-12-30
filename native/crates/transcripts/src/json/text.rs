//! What JavaScript does with a string, done on its escaped canonical form. There every escape and every literal
//! character is exactly one code point (a pair is literal, only a lone surrogate is `\udxxx`).

use std::borrow::Cow;
use std::fmt::Write as _;

#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct JsStr<'a>(Cow<'a, str>);

/// One code point of a string and where it sits in the escaped form.
#[derive(Clone, Copy)]
struct Unit {
    at: usize,
    end: usize,
    code: u32,
}

impl Unit {
    /// Its length in `"...".length`.
    fn utf16(self) -> usize {
        if self.code >= 0x10000 { 2 } else { 1 }
    }

    /// Its length after `Buffer.from`: a lone surrogate becomes U+FFFD.
    fn utf8(self) -> usize {
        char::from_u32(self.code).map_or(3, char::len_utf8)
    }
}

struct Units<'s> {
    raw: &'s str,
    at: usize,
}

impl Iterator for Units<'_> {
    type Item = Unit;

    fn next(&mut self) -> Option<Unit> {
        let at = self.at;
        let c = self.raw.get(at..)?.chars().next()?;
        let (code, len) = if c != '\\' {
            (u32::from(c), c.len_utf8())
        } else {
            match self.raw.as_bytes().get(at + 1) {
                Some(b'u') => (self.raw.get(at + 2..at + 6).and_then(|h| u32::from_str_radix(h, 16).ok()).unwrap_or(0xFFFD), 6),
                Some(b'b') => (8, 2),
                Some(b'f') => (12, 2),
                Some(b'n') => (10, 2),
                Some(b'r') => (13, 2),
                Some(b't') => (9, 2),
                Some(&other) => (u32::from(other), 2),
                None => (0xFFFD, 1),
            }
        };
        self.at = (at + len).min(self.raw.len());
        Some(Unit { at, end: self.at, code })
    }
}

/// Code points and UTF-16 units of text with no escapes in it.
fn measure(literal: &str) -> (usize, usize) {
    let (mut points, mut astral) = (0, 0);
    for &b in literal.as_bytes() {
        points += usize::from(b & 0xC0 != 0x80);
        astral += usize::from(b >= 0xF0);
    }
    (points, points + astral)
}

/// Appends one code point (or lone surrogate) as `JSON.stringify` writes it.
pub(super) fn push_code(out: &mut String, code: u32) {
    match code {
        0x22 => out.push_str("\\\""),
        0x5C => out.push_str("\\\\"),
        8 => out.push_str("\\b"),
        9 => out.push_str("\\t"),
        10 => out.push_str("\\n"),
        12 => out.push_str("\\f"),
        13 => out.push_str("\\r"),
        c if c < 0x20 => {
            let _ = write!(out, "\\u{c:04x}");
        }
        c => match char::from_u32(c) {
            Some(c) => out.push(c),
            None => {
                let _ = write!(out, "\\u{c:04x}");
            }
        },
    }
}

/// The characters `String.prototype.trim` and `\s` remove.
pub fn is_js_space(code: u32) -> bool {
    matches!(code, 9..=13 | 0x20 | 0xA0 | 0x1680 | 0x2000..=0x200A | 0x2028 | 0x2029 | 0x202F | 0x205F | 0x3000 | 0xFEFF)
}

impl<'a> JsStr<'a> {
    pub(super) fn from_canonical(raw: Cow<'a, str>) -> Self {
        JsStr(raw)
    }

    /// An ASCII name with nothing to escape.
    pub fn plain(name: &'static str) -> Self {
        JsStr(Cow::Borrowed(name))
    }

    /// Takes back a stored escaped form.
    pub fn stored(raw: &'a str) -> Self {
        JsStr(Cow::Borrowed(raw))
    }

    pub fn escape(s: &str) -> Self {
        let mut out = String::with_capacity(s.len() + s.len() / 8);
        let mut copied = 0;
        for (at, b) in s.bytes().enumerate() {
            if b == b'"' || b == b'\\' || b < 0x20 {
                out.push_str(&s[copied..at]);
                push_code(&mut out, u32::from(b));
                copied = at + 1;
            }
        }
        out.push_str(&s[copied..]);
        JsStr(Cow::Owned(out))
    }

    /// The escaped form without quotes.
    pub fn raw(&self) -> &str {
        &self.0
    }

    pub fn into_owned(self) -> JsStr<'static> {
        JsStr(Cow::Owned(self.0.into_owned()))
    }

    pub fn write(&self, out: &mut String) {
        out.push('"');
        out.push_str(&self.0);
        out.push('"');
    }

    fn units(&self) -> Units<'_> {
        Units { raw: &self.0, at: 0 }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// The text itself; a lone surrogate becomes U+FFFD.
    pub fn decode(&self) -> Cow<'_, str> {
        if !self.0.contains('\\') {
            return Cow::Borrowed(&self.0);
        }
        Cow::Owned(self.units().map(|u| char::from_u32(u.code).unwrap_or('\u{FFFD}')).collect())
    }

    pub fn starts_with(&self, prefix: &str) -> bool {
        // Valid for prefixes with nothing to escape.
        self.0.starts_with(prefix)
    }

    /// The literal runs between escapes, and each escape.
    fn walk(&self, mut literal: impl FnMut(&str), mut escape: impl FnMut(Unit)) {
        let mut at = 0;
        while let Some(found) = self.0[at..].find('\\') {
            literal(&self.0[at..at + found]);
            let mut units = Units { raw: &self.0, at: at + found };
            let Some(unit) = units.next() else { return };
            escape(unit);
            at = units.at;
        }
        literal(&self.0[at..]);
    }

    pub fn utf16_len(&self) -> usize {
        let (mut literal, mut escaped) = (0, 0);
        self.walk(|run| literal += measure(run).1, |u| escaped += u.utf16());
        literal + escaped
    }

    /// `Buffer.byteLength(text)`.
    pub fn utf8_len(&self) -> usize {
        let (mut literal, mut escaped) = (0, 0);
        self.walk(|run| literal += run.len(), |u| escaped += u.utf8());
        literal + escaped
    }

    /// Length in code points.
    pub fn points(&self) -> usize {
        let (mut literal, mut escaped) = (0, 0);
        self.walk(|run| literal += measure(run).0, |_| escaped += 1);
        literal + escaped
    }

    /// The byte offset after the first `count` code points (or the end).
    fn after(&self, mut at: usize, mut count: usize) -> usize {
        while count > 0 && at < self.0.len() {
            let run = self.0[at..].find('\\').unwrap_or(self.0.len() - at);
            if run == 0 {
                let mut units = Units { raw: &self.0, at };
                if units.next().is_none() {
                    break;
                }
                at = units.at;
                count -= 1;
                continue;
            }
            let literal = &self.0[at..at + run];
            if let Some((inside, _)) = literal.char_indices().nth(count) {
                return at + inside;
            }
            at += run;
            count -= measure(literal).0;
        }
        at
    }

    /// `text.slice(0, max)`, a split pair leaving its high surrogate.
    pub fn take_utf16(&self, max: usize) -> JsStr<'static> {
        let mut used = 0;
        for u in self.units() {
            if used + u.utf16() > max {
                let mut out = self.0[..u.at].to_owned();
                if used < max {
                    push_code(&mut out, 0xD800 + ((u.code - 0x10000) >> 10));
                }
                return JsStr(Cow::Owned(out));
            }
            used += u.utf16();
        }
        JsStr(Cow::Owned(self.0.to_string()))
    }

    /// `text.slice(-max)`, a split pair leaving its low surrogate.
    pub fn take_last_utf16(&self, max: usize) -> JsStr<'static> {
        let total = self.utf16_len();
        if total <= max {
            return JsStr(Cow::Owned(self.0.to_string()));
        }
        let skip = total - max;
        let mut passed = 0;
        for u in self.units() {
            if passed >= skip {
                return JsStr(Cow::Owned(self.0[u.at..].to_owned()));
            }
            passed += u.utf16();
            if passed > skip {
                let mut out = String::new();
                push_code(&mut out, 0xDC00 + ((u.code - 0x10000) & 0x3FF));
                out.push_str(&self.0[u.end..]);
                return JsStr(Cow::Owned(out));
            }
        }
        JsStr(Cow::Owned(String::new()))
    }

    /// Cut to at most `bytes` UTF-8 bytes without splitting a character (`cutUtf8`).
    pub fn cut_utf8(&self, bytes: usize) -> JsStr<'static> {
        let mut used = 0;
        let mut end = self.0.len();
        for u in self.units() {
            if used + u.utf8() > bytes {
                end = u.at;
                break;
            }
            used += u.utf8();
        }
        if end == self.0.len() {
            return JsStr(Cow::Owned(self.0.to_string()));
        }
        // What was cut went through a Buffer: lone surrogates before the cut are now U+FFFD.
        let head = JsStr(Cow::Borrowed(&self.0[..end]));
        if head.0.contains("\\ud") {
            let mut out = String::with_capacity(end);
            for u in head.units() {
                match char::from_u32(u.code) {
                    Some(_) => out.push_str(&head.0[u.at..u.end]),
                    None => out.push('\u{FFFD}'),
                }
            }
            return JsStr(Cow::Owned(out));
        }
        JsStr(Cow::Owned(head.0.into_owned()))
    }

    /// Code points `[from, from + take)`: the piece, how many it has, and how many the whole string has.
    pub fn code_points(&self, from: usize, take: usize) -> (&str, usize, usize) {
        let start = self.after(0, from);
        let end = self.after(start, take);
        let total = self.points();
        let taken = JsStr(Cow::Borrowed(&self.0[start..end])).points();
        (&self.0[start..end], taken, total)
    }

    /// `text.trim()`.
    pub fn trim(&self) -> JsStr<'_> {
        let mut start = None;
        let mut end = 0;
        for u in self.units() {
            if !is_js_space(u.code) {
                start.get_or_insert(u.at);
                end = u.end;
            }
        }
        JsStr(Cow::Borrowed(start.map_or("", |s| &self.0[s..end])))
    }

    pub fn is_blank(&self) -> bool {
        self.units().all(|u| is_js_space(u.code))
    }

    /// `text.split("\n")`, in escaped form.
    pub fn lines(&self) -> Vec<JsStr<'_>> {
        let mut out = Vec::new();
        let mut start = 0;
        for u in self.units() {
            if u.code == 10 {
                out.push(JsStr(Cow::Borrowed(&self.0[start..u.at])));
                start = u.end;
            }
        }
        out.push(JsStr(Cow::Borrowed(&self.0[start..])));
        out
    }

    /// `parts.join("\n")`.
    pub fn join_lines(parts: &[&JsStr<'_>]) -> JsStr<'static> {
        let mut out = String::new();
        for (i, part) in parts.iter().enumerate() {
            if i > 0 {
                out.push_str("\\n");
            }
            out.push_str(part.raw());
        }
        JsStr(Cow::Owned(out))
    }

    /// `text.replace(/^[#>*\-\s]+/gm, "")`.
    pub fn strip_line_marks(&self) -> JsStr<'static> {
        let mark = |code: u32| matches!(code, 0x23 | 0x3E | 0x2A | 0x2D) || is_js_space(code);
        let line_end = |code: u32| matches!(code, 10 | 13 | 0x2028 | 0x2029);
        let mut out = String::new();
        let mut at_line_start = true;
        let mut stripping = false;
        for u in self.units() {
            // A run that started a line goes on through line breaks.
            stripping = (at_line_start || stripping) && mark(u.code);
            if !stripping {
                out.push_str(&self.0[u.at..u.end]);
            }
            at_line_start = line_end(u.code);
        }
        JsStr(Cow::Owned(out))
    }
}
