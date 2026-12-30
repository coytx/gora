//! JSON exactly as `JSON.parse` followed by `JSON.stringify` leaves it.
//!
//! A message is kept in that canonical text, and this tree borrows from it: a string stays in its escaped form, so a
//! 30 MB tool output is never copied to be measured or passed on, and lone surrogates (JavaScript strings have them
//! after any `slice`) survive, which a Rust `String` cannot hold.

mod parse;
mod text;

pub use parse::{MAX_DEPTH, ParseError, parse};
pub use text::{JsStr, is_js_space};

use std::borrow::Cow;

#[derive(Clone, Debug, PartialEq)]
pub enum Node<'a> {
    Null,
    Bool(bool),
    /// Canonical number text.
    Num(Cow<'a, str>),
    Str(JsStr<'a>),
    Arr(Vec<Node<'a>>),
    /// In `Object.keys` order.
    Obj(Vec<Member<'a>>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Member<'a> {
    pub key: JsStr<'a>,
    pub value: Node<'a>,
}

impl<'a> Node<'a> {
    /// `value[key]` of an object; `None` is `undefined`.
    pub fn get(&self, key: &str) -> Option<&Node<'a>> {
        match self {
            Node::Obj(members) => members.iter().find(|m| m.key.raw() == key).map(|m| &m.value),
            _ => None,
        }
    }

    /// An object, not null and not an array.
    pub fn is_record(&self) -> bool {
        matches!(self, Node::Obj(_))
    }

    pub fn as_str(&self) -> Option<&JsStr<'a>> {
        match self {
            Node::Str(s) => Some(s),
            _ => None,
        }
    }

    pub fn as_arr(&self) -> Option<&[Node<'a>]> {
        match self {
            Node::Arr(items) => Some(items),
            _ => None,
        }
    }

    pub fn as_f64(&self) -> Option<f64> {
        match self {
            Node::Num(n) => n.parse().ok(),
            _ => None,
        }
    }

    /// `Boolean(value)`.
    pub fn truthy(&self) -> bool {
        match self {
            Node::Null => false,
            Node::Bool(b) => *b,
            Node::Num(n) => n.as_ref() != "0",
            Node::Str(s) => !s.raw().is_empty(),
            Node::Arr(_) | Node::Obj(_) => true,
        }
    }

    /// `object[key] = value`: an existing key keeps its place. `key` must be a plain name. Does nothing on a non-object.
    pub fn set(&mut self, key: &'static str, value: Node<'a>) {
        if let Node::Obj(members) = self {
            match members.iter_mut().find(|m| m.key.raw() == key) {
                Some(member) => member.value = value,
                None => members.push(Member { key: JsStr::plain(key), value }),
            }
        }
    }

    pub fn remove(&mut self, key: &str) {
        if let Node::Obj(members) = self {
            members.retain(|m| m.key.raw() != key);
        }
    }

    pub fn number(n: usize) -> Node<'a> {
        Node::Num(Cow::Owned(n.to_string()))
    }

    /// A string node from a Rust string.
    pub fn string(s: &str) -> Node<'a> {
        Node::Str(JsStr::escape(s))
    }

    pub fn object(members: Vec<(&'static str, Node<'a>)>) -> Node<'a> {
        Node::Obj(members.into_iter().map(|(key, value)| Member { key: JsStr::plain(key), value }).collect())
    }

    /// The UTF-8 length of `JSON.stringify(value)`.
    pub fn json_len(&self) -> usize {
        match self {
            Node::Null => 4,
            Node::Bool(true) => 4,
            Node::Bool(false) => 5,
            Node::Num(n) => n.len(),
            Node::Str(s) => s.raw().len() + 2,
            Node::Arr(items) => 2 + items.len().saturating_sub(1) + items.iter().map(Node::json_len).sum::<usize>(),
            Node::Obj(members) => {
                2 + members.len().saturating_sub(1) + members.iter().map(|m| m.key.raw().len() + 3 + m.value.json_len()).sum::<usize>()
            }
        }
    }

    pub fn write(&self, out: &mut String) {
        match self {
            Node::Null => out.push_str("null"),
            Node::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Node::Num(n) => out.push_str(n),
            Node::Str(s) => s.write(out),
            Node::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Node::Obj(members) => {
                out.push('{');
                for (i, member) in members.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    member.key.write(out);
                    out.push(':');
                    member.value.write(out);
                }
                out.push('}');
            }
        }
    }

    pub fn to_json(&self) -> String {
        let mut out = String::with_capacity(self.json_len());
        self.write(&mut out);
        out
    }
}
