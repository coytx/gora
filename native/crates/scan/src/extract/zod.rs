//! `extract/zod.ts`: the fields of a zod schema expression, read statically.
use super::types::{Ctx, NodeRef};
use crate::ast::K;
use crate::js::{self, Obj};
use crate::{keys, obj};
use serde_json::Value;
use std::collections::HashMap;

#[derive(Clone, Default)]
struct ZSchema {
    is_object: bool,
    fields: Vec<Obj>,
    inexact: bool,
    scalar: Option<&'static str>,
    enum_values: Option<Vec<String>>,
    optional: bool,
    nullable: bool,
}

pub struct ZodRead {
    pub fields: Option<Vec<Value>>,
    pub inexact: bool,
    pub schema_ref: Option<String>,
    /// Type of a non-object root (e.g. `uuid` for `z.string().uuid()`).
    pub scalar: Option<String>,
}

fn unknown(inexact: bool) -> ZSchema {
    ZSchema { inexact, scalar: Some("unknown"), ..ZSchema::default() }
}

fn scalar(name: &'static str) -> ZSchema {
    ZSchema { scalar: Some(name), ..ZSchema::default() }
}

struct Zod<'a, 'c> {
    ctx: &'a Ctx<'c>,
    /// Schemas that spread each other would be read exponentially many times.
    steps: u32,
}

pub fn read_zod_fields(ctx: &Ctx, expr: NodeRef, _file: u32) -> ZodRead {
    let mut z = Zod { ctx, steps: 50_000 };
    let root = z.schema_of(expr, 0);
    let sf = ctx.sf(expr);
    let e = sf.unwrap_expr(expr.n);
    let schema_ref = match sf.ident_text(e) {
        Some(t) => Some(t.to_owned()),
        None if sf.kind(e) == K::PropAccess && sf.expr(e).is_some_and(|o| sf.is_ident(o)) => sf.name(e).map(|n| sf.text_of(n).to_owned()),
        None => None,
    };
    let mut out = ZodRead { inexact: root.inexact, schema_ref: schema_ref.filter(|r| !r.is_empty()), fields: None, scalar: None };
    if root.is_object {
        out.fields = Some(root.fields.into_iter().take(keys::LIMIT_FIELDS).map(Value::Object).collect());
    } else {
        out.scalar = root.scalar.map(str::to_owned);
    }
    out
}

fn type_of_ctor(ctor: &str) -> &'static str {
    match ctor {
        "string" | "email" | "url" | "cuid" | "cuid2" | "ulid" | "nanoid" | "ip" | "ipv4" | "ipv6" | "jwt" | "iso" | "literal" => "string",
        "number" | "bigint" | "int" => "number",
        "boolean" => "boolean",
        "date" => "date",
        "uuid" => "uuid",
        "record" | "map" | "file" | "instanceof" => "object",
        "set" | "tuple" => "array",
        _ => "unknown",
    }
}

fn name_of(f: &Obj) -> &str {
    js::str_of(f, "name")
}

/// `new Map([...base, ...add].map(f => [f.name, f])).values()`
fn by_name(base: Vec<Obj>, add: Vec<Obj>) -> Vec<Obj> {
    let mut out: Vec<Obj> = Vec::new();
    let mut at: HashMap<String, usize> = HashMap::new();
    for f in base.into_iter().chain(add) {
        match at.get(name_of(&f)) {
            Some(&i) => out[i] = f,
            None => {
                at.insert(name_of(&f).to_owned(), out.len());
                out.push(f);
            }
        }
    }
    out
}

impl Zod<'_, '_> {
    fn object_fields(&mut self, obj: NodeRef, depth: u32) -> (Vec<Obj>, bool) {
        let sf = self.ctx.sf(obj);
        let mut fields = Vec::new();
        let mut inexact = false;
        for p in sf.properties(obj.n) {
            if self.steps == 0 || fields.len() > 20_000 {
                return (fields, true);
            }
            self.steps -= 1;
            match (sf.kind(p), sf.name(p), sf.init(p)) {
                (K::PropAssign, Some(name), Some(init)) => match sf.prop_key(name) {
                    Some(name) => fields.push(self.field_of(name, obj.at(init), depth)),
                    None => inexact = true,
                },
                (K::Shorthand, Some(name), _) => fields.push(self.field_of(sf.text_of(name), obj.at(name), depth)),
                (K::SpreadAssign, ..) => match sf.expr(p).and_then(|e| self.spread_fields(obj.at(e), depth)) {
                    Some((more, x)) => {
                        fields.extend(more);
                        inexact |= x;
                    }
                    None => inexact = true,
                },
                _ => inexact = true,
            }
        }
        (fields, inexact)
    }

    /// `...Base.shape` or `...shapeConst`.
    fn spread_fields(&mut self, expr: NodeRef, depth: u32) -> Option<(Vec<Obj>, bool)> {
        let sf = self.ctx.sf(expr);
        let e = sf.unwrap_expr(expr.n);
        if sf.kind(e) == K::PropAccess && sf.name(e).map(|n| sf.text_of(n)) == Some("shape") {
            let s = self.schema_of(expr.at(sf.expr(e)?), depth + 1);
            return s.is_object.then_some((s.fields, s.inexact));
        }
        if depth < 8
            && let Some(id) = sf.ident_text(e)
        {
            let init = self.ctx.project.resolve_ident(expr.at(e), id)?.init?;
            let isf = self.ctx.sf(init);
            let u = isf.unwrap_expr(init.n);
            if isf.kind(u) == K::Object {
                return Some(self.object_fields(init.at(u), depth + 1));
            }
        }
        None
    }

    fn field_of(&mut self, name: &str, expr: NodeRef, depth: u32) -> Obj {
        let s = self.schema_of(expr, depth + 1);
        let name = js::take(name, 120);
        let name = if name.is_empty() { "?".to_owned() } else { name };
        let mut field = obj! {"name" => name, "type" => if s.is_object { "object" } else { s.scalar.unwrap_or("unknown") }};
        if s.optional {
            field.insert("optional".into(), Value::Bool(true));
        }
        if s.nullable {
            field.insert("nullable".into(), Value::Bool(true));
        }
        if let Some(e) = s.enum_values.filter(|e| !e.is_empty()) {
            field.insert("enum".into(), Value::from(e.into_iter().take(50).collect::<Vec<_>>()));
        }
        field
    }

    fn apply_modifier(&mut self, mut s: ZSchema, name: &str, call: NodeRef, depth: u32) -> ZSchema {
        let sf = self.ctx.sf(call);
        let first = sf.arg(call.n, 0);
        match name {
            "optional" | "default" | "catch" => s.optional = true,
            "nullable" => s.nullable = true,
            "nullish" => (s.optional, s.nullable) = (true, true),
            "uuid" | "guid" if s.scalar == Some("string") => s.scalar = Some("uuid"),
            "datetime" if s.scalar == Some("string") => s.scalar = Some("timestamp"),
            "array" => return ZSchema { scalar: Some("array"), optional: s.optional, nullable: s.nullable, ..ZSchema::default() },
            "partial" if s.is_object => s.fields.iter_mut().for_each(|f| {
                f.insert("optional".into(), Value::Bool(true));
            }),
            "required" if s.is_object => s.fields.iter_mut().for_each(|f| {
                f.shift_remove("optional");
            }),
            "extend" | "safeExtend" if s.is_object => {
                let arg = first.map(|a| sf.unwrap_expr(a)).filter(|&a| sf.kind(a) == K::Object);
                match arg {
                    Some(a) => {
                        let (add, inexact) = self.object_fields(call.at(a), depth + 1);
                        s.fields = by_name(std::mem::take(&mut s.fields), add);
                        s.inexact |= inexact;
                    }
                    None => s.inexact = true,
                }
            }
            "merge" => match first.filter(|_| s.is_object) {
                Some(a) => {
                    let other = self.schema_of(call.at(a), depth + 1);
                    if other.is_object {
                        s.fields = by_name(std::mem::take(&mut s.fields), other.fields);
                        s.inexact |= other.inexact;
                    } else {
                        s.inexact = true;
                    }
                }
                None => s.inexact = true,
            },
            // inexact on purpose: the key set is applied when it is a literal, but the list is a derivation
            "pick" | "omit" => {
                s.inexact = true;
                let arg = first.map(|a| sf.unwrap_expr(a)).filter(|&a| sf.kind(a) == K::Object);
                if let Some(a) = arg.filter(|_| s.is_object) {
                    let listed: std::collections::HashSet<&str> = sf
                        .properties(a)
                        .filter_map(|p| match sf.kind(p) {
                            K::PropAssign => sf.name(p).and_then(|n| sf.prop_key(n)),
                            K::Shorthand => sf.name(p).map(|n| sf.text_of(n)),
                            _ => None,
                        })
                        .collect();
                    s.fields.retain(|f| listed.contains(name_of(f)) == (name == "pick"));
                }
            }
            _ => {}
        }
        s
    }

    fn schema_of(&mut self, expr: NodeRef, depth: u32) -> ZSchema {
        if depth > 10 || self.steps == 0 {
            return unknown(true);
        }
        self.steps -= 1;
        let sf = self.ctx.sf(expr);
        let chain = sf.chain_of(expr.n);
        let mut s;
        let mut from = 0;
        if chain.calls.is_empty() || chain.base.is_some_and(|b| !is_zod_base(self.ctx, expr.at(b))) {
            // a reference to another schema, possibly followed by modifiers
            let Some(r) = chain.base else { return unknown(true) };
            s = unknown(true);
            if matches!(sf.kind(r), K::Ident | K::PropAccess)
                && let Some(init) = self.ctx.project.resolve_expr(expr.at(r)).and_then(|d| d.init)
            {
                s = self.schema_of(init, depth + 1);
            }
        } else {
            let first = &chain.calls[0];
            if first.ident {
                return unknown(true); // createInsertSchema(table), someFactory(...)
            }
            from = 1;
            let ctor = first.name.as_str();
            let arg = sf.arg(first.node, 0);
            match ctor {
                "object" | "strictObject" | "looseObject" => {
                    s = ZSchema { is_object: true, inexact: true, ..ZSchema::default() };
                    if let Some(a) = arg.map(|a| sf.unwrap_expr(a)).filter(|&a| sf.kind(a) == K::Object) {
                        (s.fields, s.inexact) = self.object_fields(expr.at(a), depth + 1);
                    }
                }
                "enum" | "nativeEnum" => {
                    let values = arg
                        .map(|a| sf.unwrap_expr(a))
                        .filter(|&a| sf.kind(a) == K::Array)
                        .map(|a| sf.elements(a).filter_map(|e| self.ctx.project.const_string(Some(expr.at(e)), 0)).collect())
                        .unwrap_or_default();
                    s = ZSchema { enum_values: Some(values), ..scalar("enum") };
                }
                "array" => s = scalar("array"),
                "union" | "discriminatedUnion" | "intersection" | "lazy" | "preprocess" | "pipe" => s = unknown(false),
                "optional" | "nullable" => {
                    s = match arg {
                        Some(a) => self.schema_of(expr.at(a), depth + 1),
                        None => unknown(true),
                    };
                    if ctor == "optional" {
                        s.optional = true;
                    } else {
                        s.nullable = true;
                    }
                }
                _ => s = scalar(type_of_ctor(ctor)),
            }
        }
        for call in chain.calls.iter().skip(from) {
            s = self.apply_modifier(s, &call.name, expr.at(call.node), depth);
        }
        s
    }
}

fn is_zod_base(ctx: &Ctx, base: NodeRef) -> bool {
    let sf = ctx.sf(base);
    let mut n = sf.unwrap_expr(base.n);
    loop {
        if let Some(t) = sf.ident_text(n) {
            return t == "z" || t == "zod";
        }
        if sf.kind(n) != K::PropAccess || !matches!(sf.name(n).map(|c| sf.text_of(c)), Some("coerce" | "iso")) {
            return false;
        }
        match sf.expr(n) {
            Some(e) => n = sf.unwrap_expr(e),
            None => return false,
        }
    }
}
