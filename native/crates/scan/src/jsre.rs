//! JavaScript regex source compiled with JavaScript meaning: ASCII `\w \d \b`, Unicode `\s`, `.` that stops at every
//! line terminator. Lookarounds and backreferences are not supported; the callers scan those by hand.
use regex::Regex;

const SPACE: &str = r"\t\n\x0B\x0C\r \x{a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}";
const WORD: &str = "0-9A-Za-z_";

pub fn translate(src: &str) -> String {
    let mut out = String::with_capacity(src.len() * 2);
    let mut chars = src.chars().peekable();
    let mut in_class = false;
    while let Some(c) = chars.next() {
        match c {
            '\\' => {
                let Some(n) = chars.next() else {
                    out.push('\\');
                    break;
                };
                let set = match n {
                    's' => Some((SPACE, false)),
                    'S' => Some((SPACE, true)),
                    'w' => Some((WORD, false)),
                    'W' => Some((WORD, true)),
                    'd' => Some(("0-9", false)),
                    'D' => Some(("0-9", true)),
                    _ => None,
                };
                match set {
                    Some((body, neg)) => {
                        if neg {
                            out.push_str("[^");
                            out.push_str(body);
                            out.push(']');
                        } else if in_class {
                            out.push_str(body);
                        } else {
                            out.push('[');
                            out.push_str(body);
                            out.push(']');
                        }
                    }
                    None if n == 'b' && !in_class => out.push_str(r"(?-u:\b)"),
                    None => {
                        out.push('\\');
                        out.push(n);
                    }
                }
            }
            '[' if !in_class => {
                in_class = true;
                out.push('[');
                if chars.peek() == Some(&'^') {
                    out.push('^');
                    chars.next();
                }
            }
            '[' => out.push_str("\\["),
            ']' if in_class => {
                in_class = false;
                out.push(']');
            }
            // inside a class these are set operators for the regex crate
            '&' | '~' if in_class => {
                out.push('\\');
                out.push(c);
            }
            '.' if !in_class => out.push_str(r"[^\n\r\x{2028}\x{2029}]"),
            c => out.push(c),
        }
    }
    out
}

/// `flags` is a subset of "im"; "g" is how the caller iterates.
pub fn build(src: &str, flags: &str) -> Result<Regex, regex::Error> {
    let mut pre = String::new();
    if flags.contains('i') {
        pre.push_str("(?i)");
    }
    if flags.contains('m') {
        pre.push_str("(?mR)");
    }
    Regex::new(&format!("{pre}{}", translate(src)))
}

/// A constant pattern, compiled once.
#[macro_export]
macro_rules! jsre {
    ($src:expr) => {
        $crate::jsre!($src, "")
    };
    ($src:expr, $flags:expr) => {{
        static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
            #[allow(clippy::expect_used)]
            $crate::jsre::build($src, $flags).expect("constant pattern")
        });
        &*RE
    }};
}
