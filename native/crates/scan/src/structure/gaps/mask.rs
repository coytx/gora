//! Masking and signatures. The ids are hashes of these texts, so every replacement must match the TypeScript.
use crate::js;
use crate::jsre;
use sha2::{Digest, Sha256};

pub const SIGNATURE_LIMIT: usize = 160;

pub fn sha_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

/// Hides credentials in a source line: URL userinfo, JWTs, values after password/token/secret/key, long tokens.
pub fn mask_secrets(text: &str, mask: &str) -> String {
    // the classes are spelled with both cases instead of the `i` flag, which here would also fold two non-ASCII letters
    let url = jsre!(r#"(\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^\s/@"'`]+@"#);
    let jwt = jsre!(r"\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?");
    let pair = jsre!(
        r#"(\b[\w-]*(?:[pP][aA][sS][sS][wW][oO][rR][dD]|[pP][aA][sS][sS][wW][dD]|[tT][oO][kK][eE][nN]|[sS][eE][cC][rR][eE][tT]|[kK][eE][yY])[\w-]*["']?\s*[=:]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|[^\s,;)&}\]]+)"#
    );
    let out = url.replace_all(text, |m: &regex::Captures| format!("{}{mask}@", &m[1]));
    let out = jwt.replace_all(&out, regex::NoExpand(mask));
    let out = pair.replace_all(&out, |m: &regex::Captures| format!("{}{mask}", &m[1]));
    let out = jsre!(r"\b[0-9a-fA-F]{24,}\b").replace_all(&out, regex::NoExpand(mask));
    jsre!(r"[A-Za-z0-9+=_-]{32,}")
        .replace_all(&out, |m: &regex::Captures| {
            let found = &m[0];
            if found.bytes().any(|b| b.is_ascii_digit()) || found.len() >= 48 { mask.to_owned() } else { found.to_owned() }
        })
        .into_owned()
}

fn literals(s: &str) -> std::borrow::Cow<'_, str> {
    jsre!(r#""(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`"#).replace_all(s, regex::NoExpand("\"…\""))
}

/// No literal, number, long token, absolute path or e-mail survives. Idempotent.
pub fn strip_signature(signature: &str) -> String {
    let s = literals(signature);
    let s = jsre!(r#"\/(?:Users|home|srv|var|opt|tmp|root|etc|mnt)\/[^\s"'`)]*"#).replace_all(&s, regex::NoExpand("\"…\""));
    let s = jsre!(r"[\w.+-]+@[\w-]+\.[\w.-]+").replace_all(&s, regex::NoExpand("\"…\""));
    let s = jsre!(r"\b\d+(?:\.\d+)?\b").replace_all(&s, regex::NoExpand("0"));
    let s = jsre!(r"[A-Za-z0-9+=_-]{24,}").replace_all(&s, regex::NoExpand("…"));
    let s = js::squash_spaces(&s);
    js::take(js::trim(&s), SIGNATURE_LIMIT)
}

/// The shape of a source line: strings -> "…", numbers -> 0, the receiver of a decorator or call -> <var>.
pub fn normalize_signature(line: &str) -> String {
    let s = literals(line);
    // a trailing comment is not part of the shape
    let s = jsre!(r"\s+(?:#|\/\/).*$").replace(&s, "");
    let s = mask_secrets(&s, "\"…\"");
    let s = jsre!(r"\b\d+(?:\.\d+)?\b").replace_all(&s, regex::NoExpand("0"));
    let s = jsre!(r"^(@?)[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*\s*\()").replace(js::trim(&s), "${1}<var>${2}");
    strip_signature(&s)
}

pub fn pattern_id(language: &str, kind: &str, signature: &str) -> String {
    sha_hex(&format!("{language}\0{kind}\0{signature}"))[..16].to_owned()
}
