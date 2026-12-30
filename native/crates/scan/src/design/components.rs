//! `components.ts`: exported React components, how many files use each, and the variants and props that are statically
//! visible. Reads type annotations, which the shared tree leaves out, so it parses the candidate files itself.
use super::context::ScanContext;
use super::files::FileKind;
use super::graph::ImportGraph;
use super::js;
use super::routes_next::capitalize;
use super::syntax;
use super::types::{ScanComponent, limits, scan_id};
use crate::ast::{K, SourceFile};
use crate::jsre;
use oxc_allocator::Allocator;
use oxc_ast::ast::*;
use oxc_ast_visit::{Visit, walk};
use oxc_parser::{ParseOptions, Parser};
use oxc_span::{GetSpan, SourceType};
use std::collections::{HashMap, HashSet};

const COMPONENT_DIRS: [&str; 5] = ["components", "component", "ui", "widgets", "primitives"];
const ROUTE_BASES: [&str; 8] = ["page", "layout", "route", "loading", "error", "not-found", "template", "default"];
const WRAPPERS: [&str; 3] = ["forwardRef", "memo", "observer"];
const JSX_CALLS: [&str; 4] = ["createElement", "jsx", "jsxs", "jsxDEV"];
const SKIP_PROPS: [&str; 5] = ["children", "className", "ref", "style", "key"];
const MAX_TYPE_DEPTH: u32 = 5;
/// Bounds the lists a hostile file could make the type walk build.
const MAX_PROPS_SEEN: usize = 5000;

fn is_test(path: &str) -> bool {
    jsre!(r"(^|\/)__tests__\/|\.(test|spec|stories)\.[jt]sx?$").is_match(path)
}

/// `order-table` -> `OrderTable`; `index` takes its folder's name.
fn pascal_from_file(rel: &str) -> String {
    let stem_of = |p: &str| jsre!(r"\.[^.]+$").replace(js::base_of(p), "").into_owned();
    let mut stem = stem_of(rel);
    if stem == "index" {
        let folder = js::base_of(js::dir_of(rel));
        stem = if folder.is_empty() { "index".to_owned() } else { folder.to_owned() };
    }
    stem.split(|c: char| !c.is_ascii_alphanumeric()).filter(|p| !p.is_empty()).map(capitalize).collect()
}

fn is_route_file(rel: &str) -> bool {
    let base = jsre!(r"\.[^.]+$").replace(js::base_of(rel), "");
    ROUTE_BASES.contains(&base.as_ref()) && js::dir_of(rel).split('/').any(|s| s == "app" || s == "pages")
}

/// Directories of workspace packages that look like a UI library (never the repository root).
fn ui_package_dirs(ctx: &ScanContext) -> Vec<String> {
    let ui = jsre!(r"(^|[-/])ui($|[-/])|design-system");
    let mut out = Vec::new();
    for f in &ctx.files {
        if f.kind != FileKind::Package {
            continue;
        }
        let dir = js::dir_of(&f.path);
        if dir.is_empty() {
            continue;
        }
        let parsed: serde_json::Value = serde_json::from_str(ctx.text(&f.path).unwrap_or("{}")).unwrap_or_default();
        let name = parsed.get("name").and_then(serde_json::Value::as_str).unwrap_or("");
        if ui.is_match(name) || ui.is_match(js::base_of(dir)) {
            out.push(dir.to_owned());
        }
    }
    out
}

fn unwrap<'a, 'b>(mut e: &'b Expression<'a>) -> &'b Expression<'a> {
    loop {
        e = match e {
            Expression::ParenthesizedExpression(x) => &x.expression,
            Expression::TSAsExpression(x) => &x.expression,
            Expression::TSNonNullExpression(x) => &x.expression,
            Expression::TSSatisfiesExpression(x) => &x.expression,
            Expression::TSTypeAssertion(x) => &x.expression,
            Expression::AwaitExpression(x) => &x.argument,
            other => return other,
        };
    }
}

fn callee_name<'b>(call: &'b CallExpression<'_>) -> Option<&'b str> {
    match unwrap(&call.callee) {
        Expression::Identifier(i) => Some(i.name.as_str()),
        Expression::StaticMemberExpression(m) => Some(m.property.name.as_str()),
        _ => None,
    }
}

/// Lone surrogates become U+FFFD.
fn text_of(s: oxc_str::JSStr<'_>) -> String {
    s.as_str().map_or_else(|| String::from_utf16_lossy(&s.encode_utf16().collect::<Vec<_>>()), str::to_owned)
}

/// A key that is not computed.
fn prop_key(key: &PropertyKey<'_>) -> Option<String> {
    match key {
        PropertyKey::StaticIdentifier(i) => Some(i.name.to_string()),
        PropertyKey::StaticStringLiteral(s) => Some(text_of(s.value)),
        PropertyKey::StaticNumericLiteral(n) => Some(crate::js::number_to_string(n.value)),
        _ => None,
    }
}

/// The initializer of `key` in an object literal (the identifier of a shorthand).
fn object_prop<'a, 'b>(obj: &'b Expression<'a>, key: &str) -> Option<&'b Expression<'a>> {
    let Expression::ObjectExpression(o) = unwrap(obj) else { return None };
    o.properties.iter().find_map(|p| match p {
        ObjectPropertyKind::ObjectProperty(p) if prop_key(&p.key).as_deref() == Some(key) => Some(&p.value),
        _ => None,
    })
}

#[derive(Clone, Copy)]
enum Local<'a, 'b> {
    Fn(&'b Function<'a>),
    Class(&'b Class<'a>),
    Var(&'b VariableDeclarator<'a>),
    /// An anonymous default export.
    Expr(&'b Expression<'a>),
}

impl Local<'_, '_> {
    fn start(&self) -> u32 {
        match self {
            Local::Fn(f) => f.span.start,
            Local::Class(c) => c.span.start,
            Local::Var(v) => v.span.start,
            Local::Expr(e) => e.span().start,
        }
    }
}

#[derive(Clone, Copy)]
enum Body<'a, 'b> {
    Arrow(&'b ArrowFunctionExpression<'a>),
    Function(&'b Function<'a>),
    Class(&'b Class<'a>),
}

/// name -> the declaration and the offset whose line is reported.
type Locals<'a, 'b> = HashMap<&'b str, (Local<'a, 'b>, u32)>;
type Peeled<'a, 'b> = (Body<'a, 'b>, Option<&'b TSType<'a>>);

/// Peels forwardRef/memo/observer: the function or class inside and the props type of the wrapper's generics.
fn peel<'a, 'b>(expr: &'b Expression<'a>, locals: &Locals<'a, 'b>, depth: u32) -> Option<Peeled<'a, 'b>> {
    match unwrap(expr) {
        Expression::ArrowFunctionExpression(f) => Some((Body::Arrow(f), None)),
        Expression::FunctionExpression(f) => Some((Body::Function(f), None)),
        Expression::ClassExpression(c) => Some((Body::Class(c), None)),
        Expression::Identifier(i) if depth < 3 => match locals.get(i.name.as_str())?.0 {
            Local::Fn(f) => Some((Body::Function(f), None)),
            Local::Class(c) => Some((Body::Class(c), None)),
            Local::Var(v) => peel(v.init.as_ref()?, locals, depth + 1),
            Local::Expr(_) => None,
        },
        Expression::CallExpression(call) => {
            let name = callee_name(call).filter(|n| WRAPPERS.contains(n))?;
            if depth > 4 {
                return None;
            }
            let (body, inner_type) = peel(call.arguments.first()?.as_expression()?, locals, depth + 1)?;
            // forwardRef<El, Props> carries props as the second generic; memo<Props> as the first
            let at = match name {
                "forwardRef" => Some(1),
                "memo" => Some(0),
                _ => None,
            };
            let own = at.and_then(|i| call.type_arguments.as_ref()?.params.get(i));
            Some((body, own.or(inner_type)))
        }
        _ => None,
    }
}

struct Jsx(bool);
impl<'a> Visit<'a> for Jsx {
    fn visit_jsx_element(&mut self, _: &JSXElement<'a>) {
        self.0 = true;
    }
    fn visit_jsx_fragment(&mut self, _: &JSXFragment<'a>) {
        self.0 = true;
    }
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if callee_name(call).is_some_and(|n| JSX_CALLS.contains(&n)) {
            self.0 = true;
        } else if !self.0 {
            walk::walk_call_expression(self, call);
        }
    }
}

struct Names<'w> {
    wanted: &'w HashMap<String, Vec<String>>,
    found: HashSet<String>,
}
impl Names<'_> {
    fn see(&mut self, name: &str) {
        if self.wanted.contains_key(name) {
            self.found.insert(name.to_owned());
        }
    }
}
impl<'a> Visit<'a> for Names<'_> {
    fn visit_identifier_reference(&mut self, i: &IdentifierReference<'a>) {
        self.see(&i.name);
    }
    fn visit_identifier_name(&mut self, i: &IdentifierName<'a>) {
        self.see(&i.name);
    }
    fn visit_binding_identifier(&mut self, i: &BindingIdentifier<'a>) {
        self.see(&i.name);
    }
    fn visit_label_identifier(&mut self, i: &LabelIdentifier<'a>) {
        self.see(&i.name);
    }
    fn visit_jsx_identifier(&mut self, i: &JSXIdentifier<'a>) {
        self.see(&i.name);
    }
}

fn visit_body<'a, V: Visit<'a>>(v: &mut V, body: Body<'a, '_>) {
    match body {
        Body::Arrow(f) => v.visit_arrow_function_expression(f),
        Body::Function(f) => v.visit_function(f, oxc_syntax::scope::ScopeFlags::Function),
        Body::Class(c) => v.visit_class(c),
    }
}

struct Prop<'a, 'b> {
    name: String,
    ty: Option<&'b TSType<'a>>,
}

struct Types<'a, 'b> {
    program: &'b Program<'a>,
    consts: &'b HashMap<String, Vec<String>>,
    seen: HashSet<String>,
    budget: usize,
}

impl<'a, 'b> Types<'a, 'b> {
    fn props(&mut self, ty: Option<&'b TSType<'a>>, depth: u32) -> Vec<Prop<'a, 'b>> {
        let Some(ty) = ty.filter(|_| depth <= MAX_TYPE_DEPTH && self.budget > 0) else { return Vec::new() };
        match ty {
            TSType::TSParenthesizedType(t) => self.props(Some(&t.type_annotation), depth + 1),
            TSType::TSIntersectionType(t) => t.types.iter().flat_map(|t| self.props(Some(t), depth + 1)).collect(),
            TSType::TSTypeLiteral(t) => self.members(&t.members),
            TSType::TSTypeReference(t) => {
                let args = t.type_arguments.as_ref().map_or(&[][..], |a| &a.params);
                match &t.type_name {
                    TSTypeName::IdentifierReference(i) => self.named(&i.name, true, args, depth),
                    TSTypeName::QualifiedName(q) => self.named(&q.right.name, false, args, depth),
                    TSTypeName::ThisExpression(_) => Vec::new(),
                }
            }
            _ => Vec::new(),
        }
    }

    /// Props of a type named `name` (a helper type, a same-file interface or alias); unknown library types give none.
    fn named(&mut self, name: &str, plain: bool, args: &'b [TSType<'a>], depth: u32) -> Vec<Prop<'a, 'b>> {
        match name {
            "VariantProps" => {
                let Some(TSType::TSTypeQuery(q)) = args.first() else { return Vec::new() };
                let TSTypeQueryExprName::IdentifierReference(of) = &q.expr_name else { return Vec::new() };
                let mut seen = HashSet::new();
                let groups = self.consts.get(of.name.as_str()).map_or(&[][..], Vec::as_slice);
                return groups
                    .iter()
                    .map(|v| v.split(':').next().unwrap_or(""))
                    .filter(|g| seen.insert(*g))
                    .map(|g| Prop { name: g.to_owned(), ty: None })
                    .collect();
            }
            "PropsWithChildren" | "Partial" | "Required" | "Readonly" => return self.props(args.first(), depth + 1),
            "Omit" | "Pick" => {
                let keys = literal_keys(args.get(1));
                let base = self.props(args.first(), depth + 1);
                let omit = name == "Omit";
                return match keys {
                    None if omit => base,
                    None => Vec::new(),
                    Some(keys) => base.into_iter().filter(|p| keys.contains(p.name.as_str()) != omit).collect(),
                };
            }
            _ => {}
        }
        if !plain || !self.seen.insert(name.to_owned()) {
            return Vec::new();
        }
        let program = self.program;
        for st in &program.body {
            match declaration_of(st) {
                Some(Decl::Interface(i)) if i.id.name == name => {
                    let own = self.members(&i.body.body);
                    // `extends Base<X>` of the same file; library bases are unknown and skipped
                    let mut out = Vec::new();
                    for h in &i.extends {
                        if let TSTypeName::IdentifierReference(base) = &h.type_name {
                            let args = h.type_arguments.as_ref().map_or(&[][..], |a| &a.params);
                            out.extend(self.named(&base.name, true, args, depth + 1));
                        }
                    }
                    out.extend(own);
                    return out;
                }
                Some(Decl::Alias(a)) if a.id.name == name => return self.props(Some(&a.type_annotation), depth + 1),
                _ => {}
            }
        }
        Vec::new()
    }

    fn members(&mut self, members: &'b [TSSignature<'a>]) -> Vec<Prop<'a, 'b>> {
        let mut out = Vec::new();
        for m in members {
            let prop = match m {
                TSSignature::TSPropertySignature(p) => {
                    prop_key(&p.key).map(|name| Prop { name, ty: p.type_annotation.as_ref().map(|t| &t.type_annotation) })
                }
                TSSignature::TSMethodSignature(p) if p.kind == TSMethodSignatureKind::Method => prop_key(&p.key).map(|name| Prop { name, ty: None }),
                _ => None,
            };
            if let Some(p) = prop.filter(|p| !p.name.is_empty())
                && self.budget > 0
            {
                self.budget -= 1;
                out.push(p);
            }
        }
        out
    }
}

enum Decl<'a, 'b> {
    Interface(&'b TSInterfaceDeclaration<'a>),
    Alias(&'b TSTypeAliasDeclaration<'a>),
}

fn declaration_of<'a, 'b>(st: &'b Statement<'a>) -> Option<Decl<'a, 'b>> {
    match st {
        Statement::TSInterfaceDeclaration(i) => Some(Decl::Interface(i)),
        Statement::TSTypeAliasDeclaration(a) => Some(Decl::Alias(a)),
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::TSInterfaceDeclaration(i) => Some(Decl::Interface(i)),
            Declaration::TSTypeAliasDeclaration(a) => Some(Decl::Alias(a)),
            _ => None,
        },
        Statement::ExportDefaultDeclaration(e) => match &e.declaration {
            ExportDefaultDeclarationKind::TSInterfaceDeclaration(i) => Some(Decl::Interface(i)),
            _ => None,
        },
        _ => None,
    }
}

fn literal_keys(ty: Option<&TSType<'_>>) -> Option<HashSet<String>> {
    let ty = ty?;
    let parts: Vec<&TSType> = match ty {
        TSType::TSUnionType(u) => u.types.iter().collect(),
        other => vec![other],
    };
    parts
        .into_iter()
        .map(|p| match p {
            TSType::TSLiteralType(l) => match &l.literal {
                TSLiteral::StringLiteral(s) => Some(text_of(s.value)),
                _ => None,
            },
            _ => None,
        })
        .collect()
}

/// `a | "plain" | "brand"` -> ["plain", "brand"] when every member is a string literal (undefined and null are ignored).
fn union_values(ty: Option<&TSType<'_>>) -> Vec<String> {
    let Some(mut ty) = ty else { return Vec::new() };
    if let TSType::TSParenthesizedType(p) = ty {
        ty = &p.type_annotation;
    }
    let TSType::TSUnionType(u) = ty else { return Vec::new() };
    let mut out = Vec::new();
    for p in &u.types {
        match p {
            TSType::TSLiteralType(l) => match &l.literal {
                TSLiteral::StringLiteral(s) => out.push(text_of(s.value)),
                _ => return Vec::new(),
            },
            TSType::TSNullKeyword(_) | TSType::TSUndefinedKeyword(_) => {}
            _ => return Vec::new(),
        }
    }
    if out.len() >= 2 { out } else { Vec::new() }
}

/// The props type annotation of a function, class or wrapper generic.
fn props_type<'a, 'b>(body: Body<'a, 'b>, type_arg: Option<&'b TSType<'a>>) -> Option<&'b TSType<'a>> {
    if type_arg.is_some() {
        return type_arg;
    }
    let first = |this: Option<&'b TSThisParameter<'a>>, params: &'b FormalParameters<'a>| match (this, params.items.first()) {
        (Some(t), _) => t.type_annotation.as_deref(),
        (None, Some(p)) => p.type_annotation.as_deref(),
        (None, None) => params.rest.as_ref().and_then(|r| r.type_annotation.as_deref()),
    };
    match body {
        Body::Arrow(f) => first(None, &f.params).map(|t| &t.type_annotation),
        Body::Function(f) => first(f.this_param.as_deref(), &f.params).map(|t| &t.type_annotation),
        // the first heritage type: the superclass, else the first implemented interface
        Body::Class(c) => {
            let args = match &c.heritage {
                Some(h) => h.type_arguments.as_deref(),
                None => c.implements.first().and_then(|i| i.type_arguments.as_deref()),
            };
            args.and_then(|a| a.params.first())
        }
    }
}

struct Declared<'a, 'b> {
    local: Local<'a, 'b>,
    name: Option<&'b str>,
    name_at: u32,
    exported: bool,
    default: bool,
}

/// Function and class declarations and variables of a top level statement.
fn declared<'a, 'b>(st: &'b Statement<'a>) -> Vec<Declared<'a, 'b>> {
    let function = |f: &'b Function<'a>, start: u32, exported, default| {
        let name = f.id.as_ref().map(|i| i.name.as_str());
        vec![Declared { local: Local::Fn(f), name, name_at: f.id.as_ref().map_or(start, |i| i.span.start), exported, default }]
    };
    let class = |c: &'b Class<'a>, start: u32, exported, default| {
        let name = c.id.as_ref().map(|i| i.name.as_str());
        vec![Declared { local: Local::Class(c), name, name_at: c.id.as_ref().map_or(start, |i| i.span.start), exported, default }]
    };
    let variables = |v: &'b VariableDeclaration<'a>, exported| {
        v.declarations
            .iter()
            .filter_map(|d| {
                let BindingPattern::BindingIdentifier(i) = &d.id else { return None };
                Some(Declared { local: Local::Var(d), name: Some(i.name.as_str()), name_at: i.span.start, exported, default: false })
            })
            .collect::<Vec<_>>()
    };
    match st {
        Statement::FunctionDeclaration(f) => function(f, f.span.start, false, false),
        Statement::ClassDeclaration(c) => class(c, c.span.start, false, false),
        Statement::VariableDeclaration(v) => variables(v, false),
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::FunctionDeclaration(f) => function(f, e.span.start, true, false),
            Declaration::ClassDeclaration(c) => class(c, e.span.start, true, false),
            Declaration::VariableDeclaration(v) => variables(v, true),
            _ => Vec::new(),
        },
        Statement::ExportDefaultDeclaration(e) => match &e.declaration {
            ExportDefaultDeclarationKind::FunctionDeclaration(f) => function(f, e.span.start, true, true),
            ExportDefaultDeclarationKind::ClassDeclaration(c) => class(c, e.span.start, true, true),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

/// cva/tv consts of the file: name -> variant strings, in declaration order.
fn variant_consts(program: &Program<'_>) -> (Vec<String>, HashMap<String, Vec<String>>) {
    let mut order = Vec::new();
    let mut out: HashMap<String, Vec<String>> = HashMap::new();
    for st in &program.body {
        for d in declared(st) {
            let (Local::Var(var), Some(name)) = (d.local, d.name) else { continue };
            let Some(Expression::CallExpression(call)) = var.init.as_ref().map(unwrap) else { continue };
            let Expression::Identifier(callee) = unwrap(&call.callee) else { continue };
            let config = match callee.name.as_str() {
                "cva" => call.arguments.get(1),
                "tv" => call.arguments.first(),
                _ => continue,
            };
            let mut list = Vec::new();
            let variants = config.and_then(|c| c.as_expression()).and_then(|c| object_prop(c, "variants"));
            if let Some(Expression::ObjectExpression(groups)) = variants.map(unwrap) {
                for g in &groups.properties {
                    let ObjectPropertyKind::ObjectProperty(g) = g else { continue };
                    if g.shorthand {
                        continue;
                    }
                    let (Some(group), Expression::ObjectExpression(values)) = (prop_key(&g.key), unwrap(&g.value)) else { continue };
                    if group.is_empty() {
                        continue;
                    }
                    for v in &values.properties {
                        let ObjectPropertyKind::ObjectProperty(v) = v else { continue };
                        if let Some(key) = prop_key(&v.key).filter(|k| !k.is_empty()) {
                            list.push(format!("{group}:{key}"));
                        }
                    }
                }
            }
            if out.insert(name.to_owned(), list).is_none() {
                order.push(name.to_owned());
            }
        }
    }
    (order, out)
}

fn unique(list: impl IntoIterator<Item = String>) -> Vec<String> {
    crate::js::unique(list)
}

fn push<'a, 'b>(exports: &mut Vec<(String, Local<'a, 'b>, u32)>, listed: &mut HashSet<(String, u32)>, name: String, local: Local<'a, 'b>, at: u32) {
    if listed.insert((name.clone(), local.start())) {
        exports.push((name, local, at));
    }
}

/// The exported components of one file; `capped` is set when a list was cut at the scan limits.
fn components_of(rel: &str, sf: &SourceFile, original: &str, used_by: &mut dyn FnMut() -> u32, capped: &mut bool) -> Vec<ScanComponent> {
    let alloc = Allocator::default();
    let kind = if rel.ends_with(".jsx") { SourceType::jsx() } else { SourceType::tsx() };
    let options = ParseOptions { allow_return_outside_function: true, ..ParseOptions::default() };
    // the file as written; the shared tree's repaired text only when this parser cannot read it (offsets agree)
    let mut parsed = Parser::new(&alloc, original, kind).with_options(options).parse();
    if parsed.fatal_error {
        parsed = Parser::new(&alloc, sf.source(), kind).with_options(options).parse();
    }
    let program = &parsed.program;

    let mut locals: Locals = HashMap::new();
    for st in &program.body {
        for d in declared(st) {
            if let Some(name) = d.name {
                locals.insert(name, (d.local, d.name_at));
            }
        }
    }
    let (const_order, consts) = variant_consts(program);
    let mut exports: Vec<(String, Local, u32)> = Vec::new();
    let mut listed: HashSet<(String, u32)> = HashSet::new();

    for st in &program.body {
        for d in declared(st) {
            if !d.exported {
                continue;
            }
            let name = match d.name {
                Some(n) => n.to_owned(),
                None if d.default => pascal_from_file(rel),
                None => continue,
            };
            push(&mut exports, &mut listed, name, d.local, d.name_at);
        }
        match st {
            Statement::ExportDefaultDeclaration(e) => {
                let Some(expr) = e.declaration.as_expression() else { continue };
                let expr = unwrap(expr);
                if let Expression::Identifier(i) = expr {
                    if let Some(&(local, at)) = locals.get(i.name.as_str()) {
                        push(&mut exports, &mut listed, i.name.to_string(), local, at);
                    }
                } else {
                    // anonymous default: a wrapper call or an inline function; its own name when it has one
                    let own = peel(expr, &locals, 0).and_then(|(body, _)| match body {
                        Body::Function(f) if f.is_expression() => f.id.as_ref().map(|i| i.name.to_string()),
                        Body::Class(c) if c.is_expression() => c.id.as_ref().map(|i| i.name.to_string()),
                        _ => None,
                    });
                    push(&mut exports, &mut listed, own.unwrap_or_else(|| pascal_from_file(rel)), Local::Expr(expr), e.span.start);
                }
            }
            Statement::ExportNamedDeclaration(e) => {
                for el in &e.specifiers {
                    let inline_type = el.export_kind.is_type() && !e.export_kind.is_type();
                    if inline_type {
                        continue;
                    }
                    let local_name = el.local.name();
                    let Some(&(local, at)) = locals.get(local_name.as_str()) else { continue };
                    let exported = el.exported.name();
                    let name = if exported == "default" { local_name.to_string() } else { exported.to_string() };
                    push(&mut exports, &mut listed, name, local, at);
                }
            }
            _ => {}
        }
    }

    let mut found = Vec::new();
    for (name, local, at) in exports {
        if !jsre!(r"^[A-Z][A-Za-z0-9]*$").is_match(&name) {
            continue;
        }
        let peeled = match local {
            Local::Fn(f) => Some((Body::Function(f), None)),
            Local::Class(c) => Some((Body::Class(c), None)),
            Local::Var(v) => v.init.as_ref().and_then(|i| peel(i, &locals, 0)),
            Local::Expr(e) => peel(e, &locals, 0),
        };
        let Some((body, type_arg)) = peeled else { continue };
        let mut jsx = Jsx(false);
        visit_body(&mut jsx, body);
        if !jsx.0 {
            continue;
        }

        // variants: the cva/tv consts the component mentions, or the file's single one
        let mut refs = Names { wanted: &consts, found: HashSet::new() };
        if !consts.is_empty() {
            match local {
                Local::Fn(f) => refs.visit_function(f, oxc_syntax::scope::ScopeFlags::Function),
                Local::Class(c) => refs.visit_class(c),
                Local::Var(v) => refs.visit_variable_declarator(v),
                Local::Expr(e) => refs.visit_expression(e),
            }
        }
        let mut used: Vec<&String> = const_order.iter().filter(|k| refs.found.contains(*k)).collect();
        if used.is_empty() && consts.len() == 1 {
            used = const_order.iter().collect();
        }
        let mut variants: Vec<String> = used.iter().flat_map(|k| consts.get(*k).into_iter().flatten().cloned()).collect();

        let mut types = Types { program, consts: &consts, seen: HashSet::new(), budget: MAX_PROPS_SEEN };
        let props: Vec<Prop> = types.props(props_type(body, type_arg), 0).into_iter().filter(|p| !SKIP_PROPS.contains(&p.name.as_str())).collect();
        for p in &props {
            variants.extend(union_values(p.ty).into_iter().map(|v| format!("{}:{v}", p.name)));
        }

        let variants = unique(variants);
        let props = unique(props.into_iter().map(|p| p.name));
        if variants.len() > limits::VARIANTS || props.len() > limits::PROPS {
            *capped = true;
        }
        let cut = |list: Vec<String>, max: usize| (!list.is_empty()).then(|| list.into_iter().take(max).collect());
        found.push(ScanComponent {
            id: scan_id("component", &[&name, rel]),
            name: js::take(&name, limits::NAME),
            file: rel.to_owned(),
            line: Some(sf.line_at(at)),
            used_by: used_by(),
            variants: cut(variants, limits::VARIANTS),
            props: cut(props, limits::PROPS),
        });
    }
    found
}

/// `export ... from` in `importer` that resolves to `file`.
fn reexports(ctx: &ScanContext, importer: &str, file: &str) -> bool {
    let Some(sf) = ctx.source(importer) else { return false };
    sf.statements(0)
        .filter(|&st| sf.kind(st) == K::ExportDecl)
        .filter_map(|st| syntax::module_of(sf, st))
        .any(|spec| ctx.resolve_import(importer, spec).as_deref() == Some(file))
}

/// Distinct non-test files importing the file; a barrel that re-exports it is replaced by its own importers (one level).
fn used_by(ctx: &ScanContext, graph: &ImportGraph, file: &str) -> u32 {
    let mut users: HashSet<&str> = HashSet::new();
    for imp in graph.importers_of(file) {
        if imp == file || is_test(imp) {
            continue;
        }
        if reexports(ctx, imp, file) {
            users.extend(graph.importers_of(imp).iter().map(String::as_str).filter(|&up| up != file && up != imp && !is_test(up)));
        } else {
            users.insert(imp);
        }
    }
    users.len() as u32
}

pub fn extract_components(ctx: &ScanContext, graph: &ImportGraph) -> Vec<ScanComponent> {
    let package_dirs = ui_package_dirs(ctx);
    let is_candidate = |rel: &str| {
        jsre!(r"\.(tsx|jsx)$").is_match(rel)
            && !is_test(rel)
            && !is_route_file(rel)
            && (js::dir_of(rel).split('/').any(|s| COMPONENT_DIRS.contains(&s))
                || package_dirs.iter().any(|d| rel.strip_prefix(d.as_str()).is_some_and(|r| r.starts_with('/'))))
    };
    let mut found = Vec::new();
    let mut capped = false;
    let mut users: HashMap<&str, u32> = HashMap::new();
    for f in &ctx.files {
        if f.kind != FileKind::Source || !is_candidate(&f.path) {
            continue;
        }
        if ctx.expired() {
            ctx.truncate("The time budget ran out while reading components");
            break;
        }
        let Some(sf) = ctx.source(&f.path) else { continue };
        let mut count = || *users.entry(&f.path).or_insert_with(|| used_by(ctx, graph, &f.path));
        found.extend(components_of(&f.path, sf, ctx.text(&f.path).unwrap_or_else(|| sf.source()), &mut count, &mut capped));
    }
    found.sort_by(|a, b| js::cmp_utf16(&a.name, &b.name).then_with(|| js::cmp_utf16(&a.file, &b.file)));
    if found.len() > limits::COMPONENTS {
        capped = true;
        found.truncate(limits::COMPONENTS);
    }
    if capped {
        ctx.truncate("Some components, variants or props were cut at the scan limits");
    }
    found
}
