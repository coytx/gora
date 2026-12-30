//! `read-cache.ts`: the fingerprint the polled reads of «Схема» answer with. (Sharing one reading between callers is
//! `store::read_design_model_shared`.)
use base64::Engine;
use serde_json::{Value, json};
use sha1::{Digest, Sha1};

/// SHA-1 of `JSON.stringify(value)`, base64url.
pub fn rev_of(value: &Value) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha1::digest(gora_jsval::stringify(value).as_bytes()))
}

/// `rev_only` asks only whether the answer changed.
pub fn rev_answer(value: Value, rev_only: bool) -> Value {
    if rev_only { json!({ "rev": rev_of(&value) }) } else { value }
}
