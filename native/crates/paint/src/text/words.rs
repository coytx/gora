//! `text-transform: capitalize` as Chromium does it: the first character of every word, where its word iterator cuts almost at
//! every mark ("E.G.", "Hello—World", "Www.Site.Com"). Measured in Chromium: only an apostrophe or a middle dot inside a word,
//! the underscore, and characters that only shape their neighbours keep a word together.

/// Does not start or end a word of its own.
fn extends(c: char) -> bool {
    super::shape::attaches(c) || matches!(c, '\u{ad}' | '\u{2060}' | '\u{feff}' | '\u{200e}' | '\u{200f}')
}

fn in_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Byte positions of the first character of every word of `text`.
pub fn starts(text: &str) -> Vec<usize> {
    let mut out = Vec::new();
    // the last character of the word so far
    let mut last: Option<char> = None;
    let mut chars = text.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if extends(c) {
            continue;
        }
        if in_word(c) {
            if last.is_none() {
                out.push(at);
            }
            last = Some(c);
            continue;
        }
        let next = chars.clone().map(|(_, c)| c).find(|&c| !extends(c));
        let joins = match (last, next) {
            (Some(a), Some(b)) if a.is_alphabetic() && b.is_alphabetic() => matches!(c, '\'' | '’' | '‘' | '·' | '‧'),
            (Some(a), Some(b)) if a.is_numeric() && b.is_numeric() => matches!(c, '\'' | '’' | '‘' | '.' | ',' | ';'),
            _ => false,
        };
        if !joins {
            last = None;
        }
    }
    out
}

/// The title case of one character: what has no single capital stays.
pub fn title(c: char, out: &mut String) {
    match c {
        'Ǆ' | 'ǅ' | 'ǆ' => out.push('ǅ'),
        'Ǉ' | 'ǈ' | 'ǉ' => out.push('ǈ'),
        'Ǌ' | 'ǋ' | 'ǌ' => out.push('ǋ'),
        'Ǳ' | 'ǲ' | 'ǳ' => out.push('ǲ'),
        // Georgian capitals are not title case
        '\u{10d0}'..='\u{10ff}' => out.push(c),
        _ => {
            let mut up = c.to_uppercase();
            match (up.next(), up.next()) {
                (Some(u), None) => out.push(u),
                _ => out.push(c),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{starts, title};

    fn capitalized(text: &str) -> String {
        let at = starts(text);
        let mut out = String::new();
        for (i, c) in text.char_indices() {
            if at.contains(&i) { title(c, &mut out) } else { out.push(c) }
        }
        out
    }

    /// Each pair as Chromium's `innerText` gave it under `text-transform: capitalize`.
    #[test]
    fn capitalize_as_chromium_does() {
        for (from, to) in [
            ("hello—world", "Hello—World"),
            ("e.g. i.e. u.s.a", "E.G. I.E. U.S.A"),
            ("www.site.com/path", "Www.Site.Com/Path"),
            ("don't o’neil l'été", "Don't O’neil L'été"),
            ("привет-мир пр.мир т.е.", "Привет-Мир Пр.Мир Т.Е."),
            ("ab_cd _cd ab\u{ad}cd ab·cd ab:cd ab\u{200b}cd", "Ab_cd _cd Ab\u{ad}cd Ab·cd Ab:Cd Ab\u{200b}Cd"),
            ("1st 3.14abc 1a a1 1,a ab'1x a'b", "1st 3.14abc 1a A1 1,A Ab'1x A'b"),
            ("ǆ ß ﬁn iPhone (cd \"cd", "ǅ ß ﬁn IPhone (Cd \"Cd"),
        ] {
            assert_eq!(capitalized(from), to);
        }
    }
}
