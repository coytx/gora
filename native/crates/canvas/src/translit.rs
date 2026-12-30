//! Cyrillic to Latin: names that must be ASCII (file names, variable names) keep their meaning and stay distinct.

// Cyrillic letters of names, transliterated as data.
fn latin(lower: char) -> Option<&'static str> {
    Some(match lower {
        'а' => "a", 'б' => "b", 'в' => "v", 'г' => "g", 'д' => "d", 'е' | 'ё' | 'э' => "e", 'ж' => "zh", 'з' => "z", 'и' | 'і' => "i",
        'й' | 'ы' => "y", 'к' => "k", 'л' => "l", 'м' => "m", 'н' => "n", 'о' => "o", 'п' => "p", 'р' => "r", 'с' => "s", 'т' => "t",
        'у' => "u", 'ф' => "f", 'х' => "kh", 'ц' => "ts", 'ч' => "ch", 'ш' => "sh", 'щ' => "shch", 'ъ' | 'ь' => "", 'ю' => "yu",
        'я' => "ya", 'ї' => "yi", 'є' => "ye", 'ґ' => "g",
        _ => return None,
    })
}

pub fn translit(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        let mut lower = ch.to_lowercase();
        let (first, rest) = (lower.next().unwrap_or(ch), lower.next());
        let Some(t) = (if rest.is_none() { latin(first) } else { None }) else {
            out.push(ch);
            continue;
        };
        if first == ch {
            out.push_str(t);
        } else {
            let mut chars = t.chars();
            if let Some(c) = chars.next() {
                out.push(c.to_ascii_uppercase());
                out.push_str(chars.as_str());
            }
        }
    }
    out
}
