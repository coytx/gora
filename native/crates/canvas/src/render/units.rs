//! JavaScript string behaviour the renderer and the review rules depend on: UTF-16 units (with half surrogates carried as plane-15
//! characters, see `json`) and the case folding of a regex without the `u` flag.

/// The carrier of the half surrogate `0xD800 + n` is `U+F0000 + n`.
const CARRIER: u32 = 0xF0000;

fn carried(c: char) -> Option<u16> {
    let n = (c as u32).wrapping_sub(CARRIER);
    (n < 0x800).then(|| 0xD800 + n as u16)
}

/// `s.length`
pub fn len(s: &str) -> usize {
    s.chars().map(|c| if carried(c).is_some() { 1 } else { c.len_utf16() }).sum()
}

/// The code units of a string.
pub fn units(s: &str) -> Vec<u16> {
    let mut out = Vec::with_capacity(s.len());
    for c in s.chars() {
        match carried(c) {
            Some(u) => out.push(u),
            None => out.extend_from_slice(c.encode_utf16(&mut [0; 2])),
        }
    }
    out
}

/// A slice of code units back as a string; a half surrogate is carried.
pub fn from_units(units: &[u16]) -> String {
    char::decode_utf16(units.iter().copied())
        .map(|r| match r {
            Ok(c) => c,
            Err(e) => char::from_u32(CARRIER + u32::from(e.unpaired_surrogate() - 0xD800)).unwrap_or('\u{fffd}'),
        })
        .collect()
}

/// `s.slice(0, max)`
pub fn take(s: &str, max: usize) -> String {
    // a unit is never more than a byte
    if s.len() <= max {
        return s.to_string();
    }
    let u = units(s);
    from_units(&u[..max.min(u.len())])
}

/// Every carrier starts with these two UTF-8 bytes. The first one alone is looked for first: it hardly ever stands in a
/// text and is found many times faster than a pair.
pub(crate) fn has_carrier_lead(b: &[u8]) -> bool {
    b.contains(&0xF3) && b.windows(2).any(|w| w == [0xF3, 0xB0])
}

/// The text as UTF-8 leaves the process: two halves that ended up side by side are one character again, a lone one is U+FFFD.
pub fn settle(s: String) -> String {
    if !has_carrier_lead(s.as_bytes()) {
        return s;
    }
    String::from_utf16_lossy(&units(&s))
}

/// `Canonicalize` of an ECMAScript regex with `i` and without `u`.
pub fn canon(c: char) -> char {
    let mut upper = c.to_uppercase();
    match (upper.next(), upper.next()) {
        (Some(u), None) if !(u.is_ascii() && !c.is_ascii()) && (u as u32) <= 0xFFFF && (c as u32) <= 0xFFFF => u,
        _ => c,
    }
}

/// `/a|b|c/i.test(s)` for plain words.
pub fn contains_ci(s: &str, words: &[&str]) -> bool {
    let hay: Vec<char> = s.chars().map(canon).collect();
    words.iter().any(|w| {
        let needle: Vec<char> = w.chars().map(canon).collect();
        !needle.is_empty() && hay.windows(needle.len()).any(|x| x == needle)
    })
}

/// `s.toLowerCase() === word` under the `i` flag.
pub fn eq_ci(s: &str, word: &str) -> bool {
    s.chars().map(canon).eq(word.chars().map(canon))
}
