//! Shapes of the shared tree that several scan modules ask about.
use crate::ast::{F, K, SourceFile};

/// `<a>...</a>` or `<a />`: its first child is the opening element, the one with the tag.
pub fn is_jsx_element(sf: &SourceFile, n: u32) -> bool {
    sf.kind(n) == K::Jsx && opening(sf, n).is_some()
}

pub fn opening(sf: &SourceFile, n: u32) -> Option<u32> {
    let first = sf.children(n).next()?;
    (sf.kind(first) == K::Jsx && sf.node(first).field == F::Element && sf.field(first, F::Tag).is_some()).then_some(first)
}

pub fn is_jsx_fragment(sf: &SourceFile, n: u32) -> bool {
    sf.kind(n) == K::Jsx && sf.node(n).field != F::Property && sf.get_text(n).starts_with('<') && sf.field(n, F::Tag).is_none() && opening(sf, n).is_none()
}

/// The tag expression of an element.
pub fn tag_of(sf: &SourceFile, element: u32) -> Option<u32> {
    sf.field(opening(sf, element)?, F::Tag)
}

/// Elements and fragments among the children of an element or a fragment.
pub fn jsx_children<'a>(sf: &'a SourceFile, n: u32) -> impl Iterator<Item = u32> + 'a {
    sf.fields(n, F::Element).filter(move |&c| is_jsx_element(sf, c) || is_jsx_fragment(sf, c))
}

/// The value of attribute `name`: `None` when absent, `Some(None)` when it has no expression (`<Route index>`, `{}`).
pub fn attribute(sf: &SourceFile, element: u32, name: &str) -> Option<Option<u32>> {
    let open = opening(sf, element)?;
    for a in sf.fields(open, F::Property) {
        if sf.name_ident(a) != Some(name) {
            continue;
        }
        let Some(init) = sf.init(a) else { return Some(None) };
        let container = sf.kind(init) == K::Jsx && sf.get_text(init).starts_with('{');
        return Some(if container { sf.expr(init) } else { Some(init) });
    }
    None
}

pub fn exported(sf: &SourceFile, statement: u32) -> bool {
    sf.node(statement).flags & crate::ast::EXPORT != 0
}
pub fn is_default(sf: &SourceFile, statement: u32) -> bool {
    sf.node(statement).flags & crate::ast::DEFAULT != 0
}

/// The text of the `from` string of an import or export declaration.
pub fn module_of(sf: &SourceFile, statement: u32) -> Option<&str> {
    sf.field(statement, F::Module).filter(|&m| sf.kind(m) == K::Str).map(|m| sf.text_of(m))
}

/// The declarations of a `const x = 1, y = 2` statement.
pub fn declarations(sf: &SourceFile, statement: u32) -> impl Iterator<Item = u32> + '_ {
    sf.fields(statement, F::Decl).filter(move |&d| sf.kind(d) == K::VarDecl)
}

/// `(local or `PropertyName`, exported or bound name)` of the elements of `{ a, b as c }`.
pub fn specifiers(sf: &SourceFile, clause: u32) -> impl Iterator<Item = (&str, &str)> {
    sf.fields(clause, F::Element).filter_map(move |s| {
        let name = sf.text_of(sf.name(s)?);
        Some((sf.field(s, F::PropertyName).map_or(name, |p| sf.text_of(p)), name))
    })
}

/// The name of a call: `f(...)` -> `f`, `a.b.f(...)` -> `f`, else `""`.
pub fn callee_name(sf: &SourceFile, call: u32) -> &str {
    let Some(callee) = sf.expr(call).map(|c| sf.unwrap_expr(c)) else { return "" };
    match sf.kind(callee) {
        K::Ident => sf.text_of(callee),
        K::PropAccess => sf.name(callee).map_or("", |n| sf.text_of(n)),
        _ => "",
    }
}
