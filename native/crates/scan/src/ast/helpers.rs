//! `extract/ast.ts`, as methods of a parsed file.
use super::{F, K, SourceFile};
use crate::js;

pub struct ChainCall {
    pub name: String,
    pub node: u32,
    /// The identifier after the dot (the callee itself for a plain `fn(...)` call).
    pub name_node: u32,
    /// `fn(...)`: called by a bare identifier.
    pub ident: bool,
}

pub struct Chain {
    /// What the chain starts from; `None` when it starts with a bare `fn(...)` call.
    pub base: Option<u32>,
    /// Innermost first.
    pub calls: Vec<ChainCall>,
}

impl SourceFile {
    pub fn kind(&self, n: u32) -> K {
        self.node(n).kind
    }
    pub fn parent(&self, n: u32) -> Option<u32> {
        let p = self.node(n).parent;
        (p != super::NONE).then_some(p)
    }
    /// The `expression` of a node that has one (calls, member accesses, wrappers, `return`...).
    pub fn expr(&self, n: u32) -> Option<u32> {
        self.field(n, F::Expr)
    }
    pub fn name(&self, n: u32) -> Option<u32> {
        self.field(n, F::Name)
    }
    pub fn body(&self, n: u32) -> Option<u32> {
        self.field(n, F::Body)
    }
    pub fn init(&self, n: u32) -> Option<u32> {
        self.field(n, F::Init)
    }
    /// `name.text` when the name is a plain identifier.
    pub fn name_ident(&self, n: u32) -> Option<&str> {
        self.name(n).filter(|&c| self.kind(c) == K::Ident).map(|c| self.text_of(c))
    }
    pub fn is_ident(&self, n: u32) -> bool {
        self.kind(n) == K::Ident
    }
    /// The text of an identifier node, `None` for anything else.
    pub fn ident_text(&self, n: u32) -> Option<&str> {
        (self.kind(n) == K::Ident).then(|| self.text_of(n))
    }
    /// `arguments` of a call or `new`.
    pub fn args(&self, n: u32) -> Vec<u32> {
        self.fields(n, F::Arg).collect()
    }
    pub fn arg(&self, n: u32, i: usize) -> Option<u32> {
        self.fields(n, F::Arg).nth(i)
    }
    /// Parameters of a function.
    pub fn params(&self, n: u32) -> Vec<u32> {
        self.fields(n, F::Param).collect()
    }
    /// Statements of a source file, block, module block or case clause.
    pub fn statements(&self, n: u32) -> impl Iterator<Item = u32> + '_ {
        self.fields(n, F::Statement)
    }
    /// Properties of an object literal.
    pub fn properties(&self, n: u32) -> impl Iterator<Item = u32> + '_ {
        self.fields(n, F::Property)
    }
    /// Elements of an array literal or binding pattern.
    pub fn elements(&self, n: u32) -> impl Iterator<Item = u32> + '_ {
        self.fields(n, F::Element)
    }

    pub fn unwrap_expr(&self, mut n: u32) -> u32 {
        loop {
            match self.kind(n) {
                K::Paren | K::As | K::NonNull | K::Satisfies | K::TypeAssert | K::Await => match self.expr(n) {
                    Some(e) => n = e,
                    None => return n,
                },
                _ => return n,
            }
        }
    }

    pub fn chain_of(&self, expr: u32) -> Chain {
        let mut calls = Vec::new();
        let mut n = self.unwrap_expr(expr);
        let mut base = None;
        let mut bare = false;
        while self.kind(n) == K::Call {
            let Some(callee) = self.expr(n).map(|c| self.unwrap_expr(c)) else { break };
            match self.kind(callee) {
                K::PropAccess => {
                    let (Some(name), Some(object)) = (self.name(callee), self.expr(callee)) else { break };
                    calls.push(ChainCall { name: self.text_of(name).to_owned(), node: n, name_node: name, ident: false });
                    n = self.unwrap_expr(object);
                }
                K::Ident => {
                    calls.push(ChainCall { name: self.text_of(callee).to_owned(), node: n, name_node: callee, ident: true });
                    bare = true;
                    break;
                }
                _ => break,
            }
        }
        if !bare {
            base = Some(n);
        }
        calls.reverse();
        Chain { base, calls }
    }

    /// A string literal or a template without substitutions.
    pub fn string_of(&self, node: Option<u32>) -> Option<&str> {
        let n = self.unwrap_expr(node?);
        matches!(self.kind(n), K::Str | K::NoSubTemplate).then(|| self.text_of(n))
    }

    pub fn prop_key(&self, name: u32) -> Option<&str> {
        matches!(self.kind(name), K::Ident | K::Str | K::Num | K::NoSubTemplate).then(|| self.text_of(name))
    }

    /// The initializer of `key` in an object literal (also unwraps `as const`).
    pub fn object_prop(&self, obj: Option<u32>, key: &str) -> Option<u32> {
        let o = self.unwrap_expr(obj?);
        if self.kind(o) != K::Object {
            return None;
        }
        for p in self.properties(o) {
            let Some(name) = self.name(p) else { continue };
            match self.kind(p) {
                K::PropAssign if self.prop_key(name) == Some(key) => return self.init(p),
                K::Shorthand if self.text_of(name) == key => return Some(name),
                _ => {}
            }
        }
        None
    }

    /// The function literal behind an expression (arrow / function expression), if it is one.
    pub fn fn_of_expr(&self, node: Option<u32>) -> Option<u32> {
        let n = self.unwrap_expr(node?);
        matches!(self.kind(n), K::Arrow | K::FnExpr).then_some(n)
    }

    /// Source text collapsed to one line and cut to `max` characters.
    pub fn one_line(&self, n: u32, max: usize) -> String {
        js::take(js::trim(&js::squash_spaces(self.get_text(n))), max)
    }

    /// Visits `node` and everything under it, parents before children, in source order.
    pub fn walk(&self, node: u32, visit: &mut impl FnMut(u32)) {
        let mut stack = vec![node];
        let mut kids = Vec::new();
        while let Some(n) = stack.pop() {
            visit(n);
            kids.extend(self.children(n));
            stack.extend(kids.drain(..).rev());
        }
    }

    /// Every node under `node` including itself, in `walk` order.
    pub fn descendants(&self, node: u32) -> Vec<u32> {
        let mut out = Vec::new();
        self.walk(node, &mut |n| out.push(n));
        out
    }
}
