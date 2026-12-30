//! The strings `merge-logic.ts` asks the server translator for. The catalogs stay in TypeScript: the caller either
//! translates itself or hands over the messages of its language ([`Catalog`]).
use super::schema::parse_json;
use serde_json::Value;
use std::collections::HashMap;

/// `t(key, params)`; every parameter of these keys is a count.
pub trait Translate {
    fn t(&self, key: &str, params: &[(&str, u64)]) -> String;
}

impl<F: Fn(&str, &[(&str, u64)]) -> String> Translate for F {
    fn t(&self, key: &str, params: &[(&str, u64)]) -> String {
        self(key, params)
    }
}

/// The translator that answers with the key.
pub struct KeyTranslate;

impl Translate for KeyTranslate {
    fn t(&self, key: &str, _: &[(&str, u64)]) -> String {
        key.to_owned()
    }
}

/// The keys the functions here ask for.
pub const KEYS: [&str; 13] = [
    "structure.logic.seq.loop",
    "structure.logic.seq.validate",
    "structure.logic.seq.transaction",
    "structure.logic.actor.db",
    "structure.logic.actor.client",
    "structure.logic.actor.api",
    "structure.logic.headline.empty",
    "structure.logic.headline.attention",
    "structure.logic.headline.planned",
    "structure.logic.headline.mixed",
    "structure.logic.headline.allOk",
    "structure.logic.rest",
    "structure.logic.siteFiles",
];

/// `{locale, messages: {key: "text" | {one, few, many, other}}}`, as the language packs hold them (the fallback
/// between languages already applied).
pub struct Catalog {
    locale: String,
    messages: HashMap<String, Value>,
}

impl Catalog {
    pub fn new(locale: &str, messages: impl IntoIterator<Item = (String, Value)>) -> Catalog {
        Catalog { locale: locale.to_owned(), messages: messages.into_iter().collect() }
    }

    pub fn from_json(raw: &str) -> Option<Catalog> {
        let v = parse_json(raw)?;
        let messages = v.get("messages")?.as_object()?.clone();
        Some(Catalog::new(v.get("locale")?.as_str()?, messages))
    }
}

/// `Intl.PluralRules.select` for a whole number, in the interface languages.
fn category(locale: &str, n: u64) -> &'static str {
    let (ten, hundred) = (n % 10, n % 100);
    let few = (2..=4).contains(&ten) && !(12..=14).contains(&hundred);
    let millions = n != 0 && n.is_multiple_of(1_000_000);
    match locale {
        "ru" | "uk" => match () {
            () if ten == 1 && hundred != 11 => "one",
            () if few => "few",
            () => "many",
        },
        "pl" => match () {
            () if n == 1 => "one",
            () if few => "few",
            () => "many",
        },
        "cs" => match n {
            1 => "one",
            2..=4 => "few",
            _ => "other",
        },
        "fr" if n <= 1 => "one",
        "es" | "it" | "pt" if n == 1 => "one",
        "es" | "it" | "pt" | "fr" if millions => "many",
        "en" | "de" | "nl" | "sv" if n == 1 => "one",
        _ => "other",
    }
}

/// `n.toLocaleString(tag)` for a whole number.
fn format_number(locale: &str, n: u64) -> String {
    let digits = n.to_string();
    let (separator, minimum) = match locale {
        "en" => (",", 4),
        "de" | "nl" => (".", 4),
        "es" | "it" => (".", 5),
        "pl" => ("\u{a0}", 5),
        "pt" => ("\u{a0}", 5),
        "fr" => ("\u{202f}", 4),
        _ => ("\u{a0}", 4),
    };
    if digits.len() < minimum {
        return digits;
    }
    let head = (digits.len() - 1) % 3 + 1;
    let mut out = digits[..head].to_owned();
    for chunk in digits.as_bytes()[head..].chunks(3) {
        out.push_str(separator);
        out.extend(chunk.iter().map(|&b| char::from(b)));
    }
    out
}

impl Translate for Catalog {
    fn t(&self, key: &str, params: &[(&str, u64)]) -> String {
        let Some(message) = self.messages.get(key) else { return key.to_owned() };
        let count = params.iter().find(|p| p.0 == "count").map_or(0, |p| p.1);
        let text = match message {
            Value::String(s) => s.as_str(),
            forms => forms.get(category(&self.locale, count)).or_else(|| forms.get("other")).and_then(Value::as_str).unwrap_or(key),
        };
        let mut out = text.to_owned();
        for (name, value) in params {
            out = out.replace(&format!("{{{name}}}"), &format_number(&self.locale, *value));
        }
        out
    }
}
