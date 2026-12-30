//! A syntax tree shaped like the TypeScript compiler's (same node kinds, same child order), built from oxc.
//! The extractors are written against these shapes, and the tree is plain data, so files parse in parallel.

mod build;
mod helpers;
mod parse;

pub use helpers::{Chain, ChainCall};

pub use parse::{ParseError, ScriptKind, parse};

pub const NONE: u32 = u32::MAX;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum K {
    SourceFile,
    Ident,
    PrivateIdent,
    Str,
    Num,
    BigInt,
    NoSubTemplate,
    Template,
    TemplateSpan,
    TaggedTemplate,
    Regex,
    Null,
    True,
    False,
    This,
    Super,
    ImportKw,
    Array,
    Object,
    PropAssign,
    Shorthand,
    SpreadAssign,
    Spread,
    Omitted,
    Computed,
    PropAccess,
    ElemAccess,
    Call,
    New,
    Paren,
    As,
    Satisfies,
    NonNull,
    TypeAssert,
    Await,
    Yield,
    TypeOf,
    Void,
    Delete,
    PrefixUnary,
    PostfixUnary,
    Binary,
    Conditional,
    Arrow,
    FnExpr,
    ClassExpr,
    VarStmt,
    VarDeclList,
    VarDecl,
    ObjectPattern,
    ArrayPattern,
    BindingElement,
    FnDecl,
    ClassDecl,
    Method,
    Constructor,
    GetAccessor,
    SetAccessor,
    PropDecl,
    Param,
    Decorator,
    ImportDecl,
    ImportDefault,
    NamedImports,
    NamespaceImport,
    ImportSpec,
    ExportDecl,
    NamedExports,
    NamespaceExport,
    ExportSpec,
    ExportAssign,
    ExprStmt,
    Return,
    Throw,
    If,
    Block,
    For,
    ForOf,
    ForIn,
    While,
    Do,
    Switch,
    CaseClause,
    DefaultClause,
    Try,
    CatchClause,
    Labeled,
    Break,
    Continue,
    ModuleDecl,
    ModuleBlock,
    Type,
    Jsx,
    Other,
}

/// The role a node plays in its parent.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum F {
    None,
    Expr,
    Name,
    PropertyName,
    Arg,
    Param,
    Body,
    Init,
    Left,
    Right,
    Cond,
    Then,
    Else,
    Element,
    Property,
    Statement,
    Clause,
    Decl,
    Type,
    Tag,
    Decorator,
    Member,
    Catch,
    Finally,
    Module,
}

pub const EXPORT: u8 = 1;
pub const DEFAULT: u8 = 2;
/// `...rest`
pub const REST: u8 = 4;
/// `export = x`
pub const EQUALS: u8 = 8;
/// A constructor parameter with modifiers (`public status: number`).
pub const MODIFIERS: u8 = 16;

#[derive(Debug)]
pub struct Node {
    pub kind: K,
    pub field: F,
    pub flags: u8,
    pub start: u32,
    pub end: u32,
    pub parent: u32,
    first: u32,
    next: u32,
    last: u32,
    /// Binary and unary operators.
    pub op: &'static str,
    /// Only where it differs from the source slice (string values, numbers, template text).
    text: Option<Box<str>>,
}

#[derive(Debug)]
pub struct SourceFile {
    /// The file's text as read.
    pub text: String,
    /// The text the tree was built from, when syntax errors had to be patched around.
    patched: Option<String>,
    nodes: Vec<Node>,
    line_starts: Vec<u32>,
    /// 1-based line of the first syntax error.
    pub error_line: Option<u32>,
}

fn line_starts(text: &str) -> Vec<u32> {
    let bytes = text.as_bytes();
    let mut out = vec![0u32];
    for (i, b) in bytes.iter().enumerate() {
        match b {
            b'\n' => out.push(i as u32 + 1),
            b'\r' if bytes.get(i + 1) != Some(&b'\n') => out.push(i as u32 + 1),
            // U+2028 and U+2029
            0xE2 if bytes.get(i + 1) == Some(&0x80) && matches!(bytes.get(i + 2), Some(0xA8 | 0xA9)) => out.push(i as u32 + 3),
            _ => {}
        }
    }
    out
}

impl SourceFile {
    pub fn source(&self) -> &str {
        self.patched.as_deref().unwrap_or(&self.text)
    }
    pub fn node(&self, n: u32) -> &Node {
        &self.nodes[n as usize]
    }
    pub fn len(&self) -> u32 {
        self.nodes.len() as u32
    }
    pub fn is_empty(&self) -> bool {
        self.nodes.is_empty()
    }
    pub fn line_at(&self, offset: u32) -> u32 {
        self.line_starts.partition_point(|&s| s <= offset) as u32
    }
    pub fn line_of(&self, n: u32) -> u32 {
        self.line_at(self.node(n).start)
    }
    /// `node.getText()`
    pub fn get_text(&self, n: u32) -> &str {
        let node = self.node(n);
        self.source().get(node.start as usize..node.end as usize).unwrap_or("")
    }
    /// `node.text` of identifiers and literals.
    pub fn text_of(&self, n: u32) -> &str {
        match &self.node(n).text {
            Some(t) => t,
            None => self.get_text(n),
        }
    }
    pub fn children(&self, n: u32) -> Children<'_> {
        Children { file: self, next: self.node(n).first }
    }
    pub fn fields(&self, n: u32, f: F) -> impl Iterator<Item = u32> + '_ {
        self.children(n).filter(move |&c| self.node(c).field == f)
    }
    pub fn field(&self, n: u32, f: F) -> Option<u32> {
        self.fields(n, f).next()
    }
}

pub struct Children<'a> {
    file: &'a SourceFile,
    next: u32,
}

impl Iterator for Children<'_> {
    type Item = u32;
    fn next(&mut self) -> Option<u32> {
        if self.next == NONE {
            return None;
        }
        let out = self.next;
        self.next = self.file.node(out).next;
        Some(out)
    }
}
