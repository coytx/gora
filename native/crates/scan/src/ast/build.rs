//! oxc AST -> the TypeScript-shaped tree. Children are added in `ts.forEachChild` order.
use super::{DEFAULT, EQUALS, EXPORT, F, K, MODIFIERS, NONE, Node, REST};
use oxc_ast::ast::*;
use oxc_span::{GetSpan, Span};
use std::borrow::Cow;

/// A string value of the tree; lone surrogates become U+FFFD.
fn js_text<'a>(s: oxc_str::JSStr<'a>) -> Cow<'a, str> {
    s.as_str().map_or_else(|| Cow::Owned(String::from_utf16_lossy(&s.encode_utf16().collect::<Vec<_>>())), Cow::Borrowed)
}

/// Chains written without brackets (`a + a + ...`, `else if`) nest as deep as the file is long.
const MAX_DEPTH: u32 = 20_000;

/// The tree, or `None` when it nests deeper than the walks may recurse.
pub(super) fn build(program: &Program<'_>, source: &str) -> Option<Vec<Node>> {
    let mut b = Builder { nodes: Vec::new(), source, depth: 0, too_deep: false };
    let root = b.push(NONE, K::SourceFile, F::None, Span::new(0, source.len() as u32));
    for d in &program.directives {
        b.directive(root, d);
    }
    for s in &program.body {
        b.stmt(root, F::Statement, s);
    }
    (!b.too_deep).then_some(b.nodes)
}

struct Builder<'s> {
    nodes: Vec<Node>,
    source: &'s str,
    depth: u32,
    too_deep: bool,
}

impl Builder<'_> {
    fn push(&mut self, parent: u32, kind: K, field: F, span: Span) -> u32 {
        let id = self.nodes.len() as u32;
        self.nodes.push(Node { kind, field, flags: 0, start: span.start, end: span.end, parent, first: NONE, next: NONE, last: NONE, op: "", text: None });
        if parent != NONE {
            let last = self.nodes[parent as usize].last;
            if last == NONE {
                self.nodes[parent as usize].first = id;
            } else {
                self.nodes[last as usize].next = id;
            }
            self.nodes[parent as usize].last = id;
        }
        id
    }

    fn set_text(&mut self, id: u32, text: &str) {
        let n = &self.nodes[id as usize];
        if self.source.get(n.start as usize..n.end as usize) != Some(text) {
            self.nodes[id as usize].text = Some(text.into());
        }
    }

    fn flag(&mut self, id: u32, flags: u8) {
        self.nodes[id as usize].flags |= flags;
    }

    fn ident(&mut self, parent: u32, field: F, span: Span, name: &str) -> u32 {
        let name = if name == super::parse::MISSING { "" } else { name };
        let id = self.push(parent, K::Ident, field, span);
        self.set_text(id, name);
        id
    }

    fn string(&mut self, parent: u32, field: F, s: &StringLiteral<'_>) -> u32 {
        let id = self.push(parent, K::Str, field, s.span);
        self.set_text(id, &js_text(s.value));
        id
    }

    fn number(&mut self, parent: u32, field: F, n: &NumericLiteral<'_>) -> u32 {
        let id = self.push(parent, K::Num, field, n.span);
        self.set_text(id, &gora_jsval::number_to_string(n.value));
        id
    }

    fn type_node(&mut self, parent: u32, ty: Option<&TSTypeAnnotation<'_>>) {
        if let Some(t) = ty {
            self.push(parent, K::Type, F::Type, t.type_annotation.span());
        }
    }

    fn directive(&mut self, parent: u32, d: &Directive<'_>) {
        let st = self.push(parent, K::ExprStmt, F::Statement, d.span);
        self.string(st, F::Expr, &d.expression);
    }

    // ---- expressions ----
    fn expr(&mut self, p: u32, f: F, e: &Expression<'_>) -> u32 {
        if self.depth >= MAX_DEPTH {
            self.too_deep = true;
            return self.push(p, K::Other, f, e.span());
        }
        self.depth += 1;
        let id = self.expr_at(p, f, e);
        self.depth -= 1;
        id
    }

    fn expr_at(&mut self, p: u32, f: F, e: &Expression<'_>) -> u32 {
        match e {
            Expression::BooleanLiteral(x) => self.push(p, if x.value { K::True } else { K::False }, f, x.span),
            Expression::NullLiteral(x) => self.push(p, K::Null, f, x.span),
            Expression::NumericLiteral(x) => self.number(p, f, x),
            Expression::BigIntLiteral(x) => self.push(p, K::BigInt, f, x.span),
            Expression::RegExpLiteral(x) => self.push(p, K::Regex, f, x.span),
            Expression::StringLiteral(x) => self.string(p, f, x),
            Expression::TemplateLiteral(x) => self.template(p, f, x),
            Expression::Identifier(x) => self.ident(p, f, x.span, x.name.as_str()),
            Expression::ImportMeta(x) => self.push(p, K::Other, f, x.span),
            Expression::NewTarget(x) => self.push(p, K::Other, f, x.span),
            Expression::Super(x) => self.push(p, K::Super, f, x.span),
            Expression::ThisExpression(x) => self.push(p, K::This, f, x.span),
            Expression::ArrayExpression(x) => {
                let id = self.push(p, K::Array, f, x.span);
                for el in &x.elements {
                    match el {
                        ArrayExpressionElement::SpreadElement(s) => self.spread(id, F::Element, s),
                        ArrayExpressionElement::Elision(s) => {
                            self.push(id, K::Omitted, F::Element, s.span);
                        }
                        other => {
                            if let Some(e) = other.as_expression() {
                                self.expr(id, F::Element, e);
                            }
                        }
                    }
                }
                id
            }
            Expression::ObjectExpression(x) => self.object(p, f, x),
            Expression::ArrowFunctionExpression(x) => {
                let id = self.push(p, K::Arrow, f, x.span);
                self.params(id, None, &x.params);
                self.type_node(id, x.return_type.as_deref());
                match &x.body {
                    ArrowFunctionBody::FunctionBody(b) => self.body(id, b),
                    other => {
                        if let Some(e) = other.as_expression() {
                            self.expr(id, F::Body, e);
                        }
                    }
                }
                id
            }
            Expression::FunctionExpression(x) => self.function(p, f, K::FnExpr, x, x.span),
            Expression::ClassExpression(x) => self.class(p, f, K::ClassExpr, x, x.span),
            Expression::AssignmentExpression(x) => {
                let id = self.push(p, K::Binary, f, x.span);
                self.nodes[id as usize].op = x.operator.as_str();
                self.target(id, F::Left, &x.left);
                self.expr(id, F::Right, &x.right);
                id
            }
            Expression::AwaitExpression(x) => self.unary(p, f, K::Await, x.span, "", &x.argument),
            Expression::BinaryExpression(x) => self.binary(p, f, x.span, x.operator.as_str(), &x.left, &x.right),
            Expression::LogicalExpression(x) => self.binary(p, f, x.span, x.operator.as_str(), &x.left, &x.right),
            Expression::SequenceExpression(x) => {
                let id = self.push(p, K::Binary, f, x.span);
                self.nodes[id as usize].op = ",";
                for (i, e) in x.expressions.iter().enumerate() {
                    self.expr(id, if i + 1 == x.expressions.len() { F::Right } else { F::Left }, e);
                }
                id
            }
            Expression::CallExpression(x) => self.call(p, f, x),
            Expression::ChainExpression(x) => match &x.expression {
                ChainElement::CallExpression(c) => self.call(p, f, c),
                ChainElement::TSNonNullExpression(n) => self.unary(p, f, K::NonNull, n.span, "", &n.expression),
                ChainElement::ComputedMemberExpression(m) => self.computed(p, f, m),
                ChainElement::StaticMemberExpression(m) => self.static_member(p, f, m),
                ChainElement::PrivateFieldExpression(m) => self.private_member(p, f, m),
            },
            Expression::ComputedMemberExpression(m) => self.computed(p, f, m),
            Expression::StaticMemberExpression(m) => self.static_member(p, f, m),
            Expression::PrivateFieldExpression(m) => self.private_member(p, f, m),
            Expression::ConditionalExpression(x) => {
                let id = self.push(p, K::Conditional, f, x.span);
                self.expr(id, F::Cond, &x.test);
                self.expr(id, F::Then, &x.consequent);
                self.expr(id, F::Else, &x.alternate);
                id
            }
            Expression::ImportExpression(x) => {
                let id = self.push(p, K::Call, f, x.span);
                self.push(id, K::ImportKw, F::Expr, Span::new(x.span.start, x.span.start + 6));
                self.expr(id, F::Arg, &x.source);
                if let Some(o) = &x.options {
                    self.expr(id, F::Arg, o);
                }
                id
            }
            Expression::NewExpression(x) => {
                let id = self.push(p, K::New, f, x.span);
                self.expr(id, F::Expr, &x.callee);
                for a in &x.arguments {
                    self.argument(id, a);
                }
                id
            }
            Expression::ParenthesizedExpression(x) => self.unary(p, f, K::Paren, x.span, "", &x.expression),
            Expression::TaggedTemplateExpression(x) => {
                let id = self.push(p, K::TaggedTemplate, f, x.span);
                self.expr(id, F::Tag, &x.tag);
                self.template(id, F::Body, &x.quasi);
                id
            }
            Expression::UnaryExpression(x) => {
                let op = x.operator.as_str();
                let kind = match op {
                    "typeof" => K::TypeOf,
                    "void" => K::Void,
                    "delete" => K::Delete,
                    _ => K::PrefixUnary,
                };
                self.unary(p, f, kind, x.span, op, &x.argument)
            }
            Expression::UpdateExpression(x) => {
                let id = self.push(p, if x.prefix { K::PrefixUnary } else { K::PostfixUnary }, f, x.span);
                self.nodes[id as usize].op = x.operator.as_str();
                self.simple_target(id, F::Expr, &x.argument);
                id
            }
            Expression::YieldExpression(x) => {
                let id = self.push(p, K::Yield, f, x.span);
                if let Some(a) = &x.argument {
                    self.expr(id, F::Expr, a);
                }
                id
            }
            Expression::PrivateInExpression(x) => {
                let id = self.push(p, K::Binary, f, x.span);
                self.nodes[id as usize].op = "in";
                self.push(id, K::PrivateIdent, F::Left, x.left.span);
                self.expr(id, F::Right, &x.right);
                id
            }
            Expression::JSXElement(x) => self.jsx_element(p, f, x),
            Expression::JSXFragment(x) => {
                let id = self.push(p, K::Jsx, f, x.span);
                for c in &x.children {
                    self.jsx_child(id, c);
                }
                id
            }
            Expression::TSAsExpression(x) => {
                let id = self.unary(p, f, K::As, x.span, "", &x.expression);
                self.push(id, K::Type, F::Type, x.type_annotation.span());
                id
            }
            Expression::TSSatisfiesExpression(x) => {
                let id = self.unary(p, f, K::Satisfies, x.span, "", &x.expression);
                self.push(id, K::Type, F::Type, x.type_annotation.span());
                id
            }
            Expression::TSTypeAssertion(x) => self.unary(p, f, K::TypeAssert, x.span, "", &x.expression),
            Expression::TSNonNullExpression(x) => self.unary(p, f, K::NonNull, x.span, "", &x.expression),
            Expression::TSInstantiationExpression(x) => self.unary(p, f, K::Other, x.span, "", &x.expression),
            Expression::V8IntrinsicExpression(x) => self.push(p, K::Other, f, x.span),
        }
    }

    fn unary(&mut self, p: u32, f: F, kind: K, span: Span, op: &'static str, arg: &Expression<'_>) -> u32 {
        let id = self.push(p, kind, f, span);
        self.nodes[id as usize].op = op;
        self.expr(id, F::Expr, arg);
        id
    }

    fn binary(&mut self, p: u32, f: F, span: Span, op: &'static str, left: &Expression<'_>, right: &Expression<'_>) -> u32 {
        let id = self.push(p, K::Binary, f, span);
        self.nodes[id as usize].op = op;
        self.expr(id, F::Left, left);
        self.expr(id, F::Right, right);
        id
    }

    fn call(&mut self, p: u32, f: F, x: &CallExpression<'_>) -> u32 {
        let id = self.push(p, K::Call, f, x.span);
        self.expr(id, F::Expr, &x.callee);
        for a in &x.arguments {
            self.argument(id, a);
        }
        id
    }

    fn argument(&mut self, id: u32, a: &Argument<'_>) {
        match a {
            Argument::SpreadElement(s) => self.spread(id, F::Arg, s),
            other => {
                if let Some(e) = other.as_expression() {
                    self.expr(id, F::Arg, e);
                }
            }
        }
    }

    fn spread(&mut self, p: u32, f: F, s: &SpreadElement<'_>) {
        let id = self.push(p, K::Spread, f, s.span);
        self.expr(id, F::Expr, &s.argument);
    }

    fn static_member(&mut self, p: u32, f: F, m: &StaticMemberExpression<'_>) -> u32 {
        let id = self.push(p, K::PropAccess, f, m.span);
        self.expr(id, F::Expr, &m.object);
        self.ident(id, F::Name, m.property.span, m.property.name.as_str());
        id
    }

    fn private_member(&mut self, p: u32, f: F, m: &PrivateFieldExpression<'_>) -> u32 {
        let id = self.push(p, K::PropAccess, f, m.span);
        self.expr(id, F::Expr, &m.object);
        self.push(id, K::PrivateIdent, F::Name, m.field.span);
        id
    }

    fn computed(&mut self, p: u32, f: F, m: &ComputedMemberExpression<'_>) -> u32 {
        let id = self.push(p, K::ElemAccess, f, m.span);
        self.expr(id, F::Expr, &m.object);
        self.expr(id, F::Arg, &m.expression);
        id
    }

    fn template(&mut self, p: u32, f: F, t: &TemplateLiteral<'_>) -> u32 {
        let cooked = |i: usize| -> Cow<'_, str> { t.quasis.get(i).map_or(Cow::Borrowed(""), |q| q.value.cooked.map_or(Cow::Borrowed(q.value.raw.as_str()), js_text)) };
        if t.expressions.is_empty() {
            let id = self.push(p, K::NoSubTemplate, f, t.span);
            self.set_text(id, &cooked(0));
            return id;
        }
        let id = self.push(p, K::Template, f, t.span);
        self.set_text(id, &cooked(0));
        for (i, e) in t.expressions.iter().enumerate() {
            let span = Span::new(e.span().start, t.quasis.get(i + 1).map_or(t.span.end, |q| q.span.end));
            let s = self.push(id, K::TemplateSpan, F::Element, span);
            self.set_text(s, &cooked(i + 1));
            self.expr(s, F::Expr, e);
        }
        id
    }

    fn object(&mut self, p: u32, f: F, o: &ObjectExpression<'_>) -> u32 {
        let id = self.push(p, K::Object, f, o.span);
        for prop in &o.properties {
            match prop {
                ObjectPropertyKind::SpreadProperty(s) => {
                    let n = self.push(id, K::SpreadAssign, F::Property, s.span);
                    self.expr(n, F::Expr, &s.argument);
                }
                ObjectPropertyKind::ObjectProperty(x) => {
                    if x.shorthand {
                        let n = self.push(id, K::Shorthand, F::Property, x.span);
                        if let PropertyKey::StaticIdentifier(i) = &x.key {
                            self.ident(n, F::Name, i.span, i.name.as_str());
                        }
                    } else {
                        let n = self.push(id, K::PropAssign, F::Property, x.span);
                        self.property_key(n, &x.key);
                        self.expr(n, F::Init, &x.value);
                    }
                }
                ObjectPropertyKind::MethodProperty(x) => {
                    let kind = match x.kind {
                        ObjectMethodKind::Get => K::GetAccessor,
                        ObjectMethodKind::Set => K::SetAccessor,
                        ObjectMethodKind::Method => K::Method,
                    };
                    let n = self.push(id, kind, F::Property, x.span);
                    self.property_key(n, &x.key);
                    self.function_parts(n, &x.value);
                }
            }
        }
        id
    }

    /// A key that is neither an identifier nor a literal was written in brackets.
    fn property_key(&mut self, p: u32, key: &PropertyKey<'_>) {
        match key {
            PropertyKey::StaticIdentifier(i) => {
                self.ident(p, F::Name, i.span, i.name.as_str());
            }
            PropertyKey::StaticStringLiteral(x) => {
                self.string(p, F::Name, x);
            }
            PropertyKey::StaticNumericLiteral(x) => {
                self.number(p, F::Name, x);
            }
            PropertyKey::StaticBigIntLiteral(x) => {
                self.push(p, K::BigInt, F::Name, x.span);
            }
            PropertyKey::PrivateIdentifier(i) => {
                self.push(p, K::PrivateIdent, F::Name, i.span);
            }
            other => {
                let Some(e) = other.as_expression() else { return };
                // `[x]` is a computed name; a bare literal written as one stays a literal
                let before = self.source.get(..e.span().start as usize).unwrap_or("").trim_end();
                if before.ends_with('[') {
                    let c = self.push(p, K::Computed, F::Name, e.span());
                    self.expr(c, F::Expr, e);
                } else {
                    self.expr(p, F::Name, e);
                }
            }
        }
    }

    // ---- assignment targets (TypeScript reads them as expressions) ----
    fn target(&mut self, p: u32, f: F, t: &AssignmentTarget<'_>) {
        match t {
            AssignmentTarget::ArrayAssignmentTarget(a) => {
                let id = self.push(p, K::Array, f, a.span);
                for el in &a.elements {
                    match el {
                        ArrayAssignmentTargetElement::Elision(e) => {
                            self.push(id, K::Omitted, F::Element, e.span);
                        }
                        other => {
                            if let Some(t) = other.as_assignment_target_maybe_default() {
                                self.maybe_default(id, F::Element, t);
                            }
                        }
                    }
                }
                if let Some(r) = &a.rest {
                    let s = self.push(id, K::Spread, F::Element, r.span);
                    self.target(s, F::Expr, &r.target);
                }
            }
            AssignmentTarget::ObjectAssignmentTarget(o) => {
                let id = self.push(p, K::Object, f, o.span);
                for prop in &o.properties {
                    match prop {
                        AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(x) => {
                            let n = self.push(id, K::Shorthand, F::Property, x.span);
                            self.ident(n, F::Name, x.binding.span, x.binding.name.as_str());
                            if let Some(i) = &x.init {
                                self.expr(n, F::Init, i);
                            }
                        }
                        AssignmentTargetProperty::AssignmentTargetPropertyProperty(x) => {
                            let n = self.push(id, K::PropAssign, F::Property, x.span);
                            self.property_key(n, &x.name);
                            self.maybe_default(n, F::Init, &x.binding);
                        }
                    }
                }
                if let Some(r) = &o.rest {
                    let s = self.push(id, K::SpreadAssign, F::Property, r.span);
                    self.target(s, F::Expr, &r.target);
                }
            }
            other => {
                if let Some(s) = other.as_simple_assignment_target() {
                    self.simple_target(p, f, s);
                }
            }
        }
    }

    fn maybe_default(&mut self, p: u32, f: F, t: &AssignmentTargetMaybeDefault<'_>) {
        match t {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => {
                let id = self.push(p, K::Binary, f, d.span);
                self.nodes[id as usize].op = "=";
                self.target(id, F::Left, &d.binding);
                self.expr(id, F::Right, &d.init);
            }
            other => {
                if let Some(t) = other.as_assignment_target() {
                    self.target(p, f, t);
                }
            }
        }
    }

    fn simple_target(&mut self, p: u32, f: F, t: &SimpleAssignmentTarget<'_>) {
        match t {
            SimpleAssignmentTarget::AssignmentTargetIdentifier(i) => {
                self.ident(p, f, i.span, i.name.as_str());
            }
            SimpleAssignmentTarget::TSAsExpression(x) => {
                self.unary(p, f, K::As, x.span, "", &x.expression);
            }
            SimpleAssignmentTarget::TSSatisfiesExpression(x) => {
                self.unary(p, f, K::Satisfies, x.span, "", &x.expression);
            }
            SimpleAssignmentTarget::TSNonNullExpression(x) => {
                self.unary(p, f, K::NonNull, x.span, "", &x.expression);
            }
            SimpleAssignmentTarget::TSTypeAssertion(x) => {
                self.unary(p, f, K::TypeAssert, x.span, "", &x.expression);
            }
            SimpleAssignmentTarget::ComputedMemberExpression(m) => {
                self.computed(p, f, m);
            }
            SimpleAssignmentTarget::StaticMemberExpression(m) => {
                self.static_member(p, f, m);
            }
            SimpleAssignmentTarget::PrivateFieldExpression(m) => {
                self.private_member(p, f, m);
            }
        }
    }

    // ---- JSX ----
    fn jsx_element(&mut self, p: u32, f: F, e: &JSXElement<'_>) -> u32 {
        let id = self.push(p, K::Jsx, f, e.span);
        let open = self.push(id, K::Jsx, F::Element, e.opening_element.span);
        self.jsx_name(open, &e.opening_element.name);
        for a in &e.opening_element.attributes {
            match a {
                JSXAttributeItem::SpreadAttribute(s) => {
                    let n = self.push(open, K::Jsx, F::Property, s.span);
                    self.expr(n, F::Expr, &s.argument);
                }
                JSXAttributeItem::Attribute(a) => {
                    let n = self.push(open, K::Jsx, F::Property, a.span);
                    let name = a.name.span();
                    let text = self.source.get(name.start as usize..name.end as usize).unwrap_or("").to_owned();
                    self.ident(n, F::Name, name, &text);
                    match &a.value {
                        Some(JSXAttributeValue::StringLiteral(s)) => {
                            self.string(n, F::Init, s);
                        }
                        Some(JSXAttributeValue::ExpressionContainer(c)) => self.jsx_container(n, c),
                        Some(JSXAttributeValue::Element(el)) => {
                            self.jsx_element(n, F::Init, el);
                        }
                        Some(JSXAttributeValue::Fragment(fr)) => {
                            let j = self.push(n, K::Jsx, F::Init, fr.span);
                            for c in &fr.children {
                                self.jsx_child(j, c);
                            }
                        }
                        None => {}
                    }
                }
            }
        }
        for c in &e.children {
            self.jsx_child(id, c);
        }
        if let Some(close) = &e.closing_element {
            let n = self.push(id, K::Jsx, F::Element, close.span);
            self.jsx_name(n, &close.name);
        }
        id
    }

    fn jsx_name(&mut self, p: u32, name: &JSXElementName<'_>) {
        let span = name.span();
        let text = self.source.get(span.start as usize..span.end as usize).unwrap_or("");
        let parts: Vec<String> = text.split('.').map(str::to_owned).collect();
        self.dotted(p, F::Tag, span.start, &parts);
    }

    /// `a.b.c` as nested property accesses, the way TypeScript reads a JSX tag or a heritage name.
    fn dotted(&mut self, p: u32, f: F, start: u32, parts: &[String]) {
        let Some((last, rest)) = parts.split_last() else { return };
        let len: usize = parts.iter().map(|s| s.len() + 1).sum::<usize>() - 1;
        let end = start + len as u32;
        if rest.is_empty() {
            self.ident(p, f, Span::new(start, end), last);
            return;
        }
        let id = self.push(p, K::PropAccess, f, Span::new(start, end));
        self.dotted(id, F::Expr, start, rest);
        self.ident(id, F::Name, Span::new(end - last.len() as u32, end), last);
    }

    fn jsx_container(&mut self, p: u32, c: &JSXExpressionContainer<'_>) {
        let n = self.push(p, K::Jsx, F::Init, c.span);
        if let Some(e) = c.expression.as_expression() {
            self.expr(n, F::Expr, e);
        }
    }

    fn jsx_child(&mut self, p: u32, c: &JSXChild<'_>) {
        match c {
            JSXChild::Element(e) => {
                self.jsx_element(p, F::Element, e);
            }
            JSXChild::Fragment(fr) => {
                let j = self.push(p, K::Jsx, F::Element, fr.span);
                for c in &fr.children {
                    self.jsx_child(j, c);
                }
            }
            JSXChild::ExpressionContainer(c) => self.jsx_container(p, c),
            JSXChild::Spread(s) => {
                let n = self.push(p, K::Jsx, F::Element, s.span);
                self.expr(n, F::Expr, &s.expression);
            }
            JSXChild::Text(_) => {}
        }
    }

    // ---- patterns, functions, classes ----
    fn pattern(&mut self, p: u32, f: F, pat: &BindingPattern<'_>) {
        match pat {
            BindingPattern::BindingIdentifier(i) => {
                self.ident(p, f, i.span, i.name.as_str());
            }
            BindingPattern::ObjectPattern(o) => {
                let id = self.push(p, K::ObjectPattern, f, o.span);
                for x in &o.properties {
                    let el = self.push(id, K::BindingElement, F::Element, x.span);
                    let (value, default) = split_default(&x.value);
                    if !x.shorthand {
                        match &x.key {
                            PropertyKey::StaticIdentifier(i) => {
                                self.ident(el, F::PropertyName, i.span, i.name.as_str());
                            }
                            PropertyKey::StaticStringLiteral(s) => {
                                self.string(el, F::PropertyName, s);
                            }
                            PropertyKey::StaticNumericLiteral(n) => {
                                self.number(el, F::PropertyName, n);
                            }
                            other => {
                                if let Some(e) = other.as_expression() {
                                    self.expr(el, F::PropertyName, e);
                                }
                            }
                        }
                    }
                    self.pattern(el, F::Name, value);
                    if let Some(d) = default {
                        self.expr(el, F::Init, d);
                    }
                }
                if let Some(r) = &o.rest {
                    let el = self.push(id, K::BindingElement, F::Element, r.span);
                    self.flag(el, REST);
                    self.pattern(el, F::Name, &r.argument);
                }
            }
            BindingPattern::ArrayPattern(a) => {
                let id = self.push(p, K::ArrayPattern, f, a.span);
                for x in &a.elements {
                    match x {
                        ArrayPatternElement::Elision(e) => {
                            self.push(id, K::Omitted, F::Element, e.span);
                        }
                        other => {
                            let Some(x) = other.as_binding_pattern() else { continue };
                            let el = self.push(id, K::BindingElement, F::Element, x.span());
                            let (value, default) = split_default(x);
                            self.pattern(el, F::Name, value);
                            if let Some(d) = default {
                                self.expr(el, F::Init, d);
                            }
                        }
                    }
                }
                if let Some(r) = &a.rest {
                    let el = self.push(id, K::BindingElement, F::Element, r.span);
                    self.flag(el, REST);
                    self.pattern(el, F::Name, &r.argument);
                }
            }
            BindingPattern::AssignmentPattern(x) => self.pattern(p, f, &x.left),
        }
    }

    fn params(&mut self, p: u32, this: Option<&TSThisParameter<'_>>, params: &FormalParameters<'_>) {
        if let Some(t) = this {
            let id = self.push(p, K::Param, F::Param, t.span);
            self.ident(id, F::Name, t.this_span, "this");
            self.type_node(id, t.type_annotation.as_deref());
        }
        for x in &params.items {
            let id = self.push(p, K::Param, F::Param, x.span);
            if x.accessibility.is_some() || x.readonly || x.r#override || !x.decorators.is_empty() {
                self.flag(id, MODIFIERS);
            }
            self.decorators(id, &x.decorators);
            let (value, default) = split_default(&x.pattern);
            self.pattern(id, F::Name, value);
            self.type_node(id, x.type_annotation.as_deref());
            if let Some(d) = &x.initializer {
                self.expr(id, F::Init, d);
            } else if let Some(d) = default {
                self.expr(id, F::Init, d);
            }
        }
        if let Some(r) = &params.rest {
            let id = self.push(p, K::Param, F::Param, r.span);
            self.flag(id, REST);
            self.pattern(id, F::Name, &r.rest.argument);
            self.type_node(id, r.type_annotation.as_deref());
        }
    }

    fn body(&mut self, p: u32, body: &FunctionBody<'_>) {
        let id = self.push(p, K::Block, F::Body, body.span);
        for d in &body.directives {
            self.directive(id, d);
        }
        for s in &body.statements {
            self.stmt(id, F::Statement, s);
        }
    }

    fn function_parts(&mut self, id: u32, func: &Function<'_>) {
        self.params(id, func.this_param.as_deref(), &func.params);
        self.type_node(id, func.return_type.as_deref());
        if let Some(b) = &func.body {
            self.body(id, b);
        }
    }

    fn function(&mut self, p: u32, f: F, kind: K, func: &Function<'_>, span: Span) -> u32 {
        let id = self.push(p, kind, f, span);
        if let Some(n) = &func.id {
            self.ident(id, F::Name, n.span, n.name.as_str());
        }
        self.function_parts(id, func);
        id
    }

    fn decorators(&mut self, p: u32, list: &[oxc_ast::ast::Decorator<'_>]) {
        for d in list {
            let id = self.push(p, K::Decorator, F::Decorator, d.span);
            self.expr(id, F::Expr, &d.expression);
        }
    }

    fn class(&mut self, p: u32, f: F, kind: K, c: &Class<'_>, span: Span) -> u32 {
        let span = Span::new(c.decorators.first().map_or(span.start, |d| d.span.start.min(span.start)), span.end);
        let id = self.push(p, kind, f, span);
        self.decorators(id, &c.decorators);
        if let Some(n) = &c.id {
            self.ident(id, F::Name, n.span, n.name.as_str());
        }
        if let Some(h) = &c.heritage {
            self.expr(id, F::Expr, &h.expression);
        }
        for el in &c.body.body {
            match el {
                ClassElement::MethodDefinition(m) => {
                    let kind = match m.kind {
                        MethodDefinitionKind::Constructor => K::Constructor,
                        MethodDefinitionKind::Method => K::Method,
                        MethodDefinitionKind::Get => K::GetAccessor,
                        MethodDefinitionKind::Set => K::SetAccessor,
                    };
                    let start = m.decorators.first().map_or(m.span.start, |d| d.span.start.min(m.span.start));
                    let n = self.push(id, kind, F::Member, Span::new(start, m.span.end));
                    self.decorators(n, &m.decorators);
                    if !matches!(m.kind, MethodDefinitionKind::Constructor) {
                        self.property_key(n, &m.key);
                    }
                    self.function_parts(n, &m.value);
                }
                ClassElement::PropertyDefinition(m) => {
                    let start = m.decorators.first().map_or(m.span.start, |d| d.span.start.min(m.span.start));
                    let n = self.push(id, K::PropDecl, F::Member, Span::new(start, m.span.end));
                    self.decorators(n, &m.decorators);
                    self.property_key(n, &m.key);
                    self.type_node(n, m.type_annotation.as_deref());
                    if let Some(v) = &m.value {
                        self.expr(n, F::Init, v);
                    }
                }
                ClassElement::AccessorProperty(m) => {
                    let n = self.push(id, K::PropDecl, F::Member, m.span);
                    self.property_key(n, &m.key);
                    if let Some(v) = &m.value {
                        self.expr(n, F::Init, v);
                    }
                }
                ClassElement::StaticBlock(b) => {
                    let n = self.push(id, K::Block, F::Member, b.span);
                    for s in &b.body {
                        self.stmt(n, F::Statement, s);
                    }
                }
                ClassElement::TSIndexSignature(_) => {}
            }
        }
        id
    }

    // ---- statements ----
    fn var_list(&mut self, p: u32, f: F, v: &VariableDeclaration<'_>, kind: K, span: Span) -> u32 {
        let id = self.push(p, kind, f, span);
        for d in &v.declarations {
            let n = self.push(id, K::VarDecl, F::Decl, d.span);
            self.pattern(n, F::Name, &d.id);
            self.type_node(n, d.type_annotation.as_deref());
            if let Some(i) = &d.init {
                self.expr(n, F::Init, i);
            }
        }
        id
    }

    fn stmts(&mut self, p: u32, list: &[Statement<'_>]) {
        for s in list {
            self.stmt(p, F::Statement, s);
        }
    }

    fn block(&mut self, p: u32, f: F, b: &BlockStatement<'_>) {
        let id = self.push(p, K::Block, f, b.span);
        self.stmts(id, &b.body);
    }

    fn stmt(&mut self, p: u32, f: F, s: &Statement<'_>) {
        if self.depth >= MAX_DEPTH {
            self.too_deep = true;
            return;
        }
        self.depth += 1;
        self.stmt_at(p, f, s);
        self.depth -= 1;
    }

    fn stmt_at(&mut self, p: u32, f: F, s: &Statement<'_>) {
        match s {
            Statement::BlockStatement(b) => self.block(p, f, b),
            Statement::BreakStatement(x) => {
                self.push(p, K::Break, f, x.span);
            }
            Statement::ContinueStatement(x) => {
                self.push(p, K::Continue, f, x.span);
            }
            Statement::DebuggerStatement(x) => {
                self.push(p, K::Other, f, x.span);
            }
            Statement::DoWhileStatement(x) => {
                let id = self.push(p, K::Do, f, x.span);
                self.stmt(id, F::Body, &x.body);
                self.expr(id, F::Cond, &x.test);
            }
            Statement::EmptyStatement(x) => {
                self.push(p, K::Other, f, x.span);
            }
            Statement::ExpressionStatement(x) => {
                let id = self.push(p, K::ExprStmt, f, x.span);
                self.expr(id, F::Expr, &x.expression);
            }
            Statement::ForInStatement(x) => {
                let id = self.push(p, K::ForIn, f, x.span);
                self.for_left(id, &x.left);
                self.expr(id, F::Expr, &x.right);
                self.stmt(id, F::Body, &x.body);
            }
            Statement::ForOfStatement(x) => {
                let id = self.push(p, K::ForOf, f, x.span);
                self.for_left(id, &x.left);
                self.expr(id, F::Expr, &x.right);
                self.stmt(id, F::Body, &x.body);
            }
            Statement::ForStatement(x) => {
                let id = self.push(p, K::For, f, x.span);
                match &x.init {
                    Some(ForStatementInit::VariableDeclaration(v)) => {
                        self.var_list(id, F::Init, v, K::VarDeclList, v.span);
                    }
                    Some(other) => {
                        if let Some(e) = other.as_expression() {
                            self.expr(id, F::Init, e);
                        }
                    }
                    None => {}
                }
                if let Some(t) = &x.test {
                    self.expr(id, F::Cond, t);
                }
                if let Some(u) = &x.update {
                    self.expr(id, F::Right, u);
                }
                self.stmt(id, F::Body, &x.body);
            }
            Statement::IfStatement(x) => {
                let id = self.push(p, K::If, f, x.span);
                self.expr(id, F::Cond, &x.test);
                self.stmt(id, F::Then, &x.consequent);
                if let Some(e) = &x.alternate {
                    self.stmt(id, F::Else, e);
                }
            }
            Statement::LabeledStatement(x) => {
                let id = self.push(p, K::Labeled, f, x.span);
                self.ident(id, F::Name, x.label.span, x.label.name.as_str());
                self.stmt(id, F::Body, &x.body);
            }
            Statement::ReturnStatement(x) => {
                let id = self.push(p, K::Return, f, x.span);
                if let Some(a) = &x.argument {
                    self.expr(id, F::Expr, a);
                }
            }
            Statement::SwitchStatement(x) => {
                let id = self.push(p, K::Switch, f, x.span);
                self.expr(id, F::Expr, &x.discriminant);
                for c in &x.cases {
                    let n = self.push(id, if c.test.is_some() { K::CaseClause } else { K::DefaultClause }, F::Clause, c.span);
                    if let Some(t) = &c.test {
                        self.expr(n, F::Expr, t);
                    }
                    self.stmts(n, &c.consequent);
                }
            }
            Statement::ThrowStatement(x) => {
                let id = self.push(p, K::Throw, f, x.span);
                self.expr(id, F::Expr, &x.argument);
            }
            Statement::TryStatement(x) => {
                let id = self.push(p, K::Try, f, x.span);
                self.block(id, F::Body, &x.block);
                if let Some(h) = &x.handler {
                    let c = self.push(id, K::CatchClause, F::Catch, h.span);
                    if let Some(param) = &h.param {
                        let d = self.push(c, K::VarDecl, F::Decl, param.span);
                        self.pattern(d, F::Name, &param.pattern);
                    }
                    self.block(c, F::Body, &h.body);
                }
                if let Some(fin) = &x.finalizer {
                    self.block(id, F::Finally, fin);
                }
            }
            Statement::WhileStatement(x) => {
                let id = self.push(p, K::While, f, x.span);
                self.expr(id, F::Cond, &x.test);
                self.stmt(id, F::Body, &x.body);
            }
            Statement::WithStatement(x) => {
                let id = self.push(p, K::Other, f, x.span);
                self.expr(id, F::Expr, &x.object);
                self.stmt(id, F::Body, &x.body);
            }
            Statement::VariableDeclaration(v) => {
                self.var_list(p, f, v, K::VarStmt, v.span);
            }
            Statement::FunctionDeclaration(func) => {
                self.function(p, f, K::FnDecl, func, func.span);
            }
            Statement::ClassDeclaration(c) => {
                self.class(p, f, K::ClassDecl, c, c.span);
            }
            Statement::TSNamespaceDeclaration(m) => self.namespace(p, f, m),
            Statement::TSExternalModuleDeclaration(m) => self.external_module(p, f, m),
            Statement::TSTypeAliasDeclaration(_)
            | Statement::TSInterfaceDeclaration(_)
            | Statement::TSEnumDeclaration(_)
            | Statement::TSImportEqualsDeclaration(_)
            | Statement::TSGlobalDeclaration(_)
            | Statement::TSNamespaceExportDeclaration(_) => {
                self.push(p, K::Other, f, s.span());
            }
            Statement::ImportDeclaration(x) => self.import(p, f, x),
            Statement::ExportAllDeclaration(x) => {
                let id = self.push(p, K::ExportDecl, f, x.span);
                if let Some(name) = &x.exported {
                    let ns = self.push(id, K::NamespaceExport, F::Clause, name.span());
                    self.module_name(ns, F::Name, name);
                }
                self.string(id, F::Module, &x.source);
            }
            Statement::ExportDefaultDeclaration(x) => match &x.declaration {
                ExportDefaultDeclarationKind::FunctionDeclaration(func) => {
                    let id = self.function(p, f, K::FnDecl, func, Span::new(x.span.start, func.span.end));
                    self.flag(id, EXPORT | DEFAULT);
                }
                ExportDefaultDeclarationKind::ClassDeclaration(c) => {
                    let id = self.class(p, f, K::ClassDecl, c, Span::new(x.span.start, c.span.end));
                    self.flag(id, EXPORT | DEFAULT);
                }
                ExportDefaultDeclarationKind::TSInterfaceDeclaration(_) => {
                    self.push(p, K::Other, f, x.span);
                }
                other => {
                    let id = self.push(p, K::ExportAssign, f, x.span);
                    if let Some(e) = other.as_expression() {
                        self.expr(id, F::Expr, e);
                    }
                }
            },
            Statement::ExportDeclaration(x) => {
                let id = match &x.declaration {
                    Declaration::VariableDeclaration(v) => self.var_list(p, f, v, K::VarStmt, x.span),
                    Declaration::FunctionDeclaration(func) => self.function(p, f, K::FnDecl, func, x.span),
                    Declaration::ClassDeclaration(c) => self.class(p, f, K::ClassDecl, c, x.span),
                    Declaration::TSNamespaceDeclaration(m) => return self.namespace(p, f, m),
                    Declaration::TSExternalModuleDeclaration(m) => return self.external_module(p, f, m),
                    _ => {
                        self.push(p, K::Other, f, x.span);
                        return;
                    }
                };
                self.flag(id, EXPORT);
            }
            Statement::ExportNamedDeclaration(x) => self.export_list(p, f, x.span, &x.specifiers, None),
            Statement::ExportFromDeclaration(x) => self.export_list(p, f, x.span, &x.specifiers, Some(&x.source)),
            Statement::TSExportAssignment(x) => {
                let id = self.push(p, K::ExportAssign, f, x.span);
                self.flag(id, EQUALS);
                self.expr(id, F::Expr, &x.expression);
            }
        }
    }

    fn for_left(&mut self, id: u32, left: &ForStatementLeft<'_>) {
        match left {
            ForStatementLeft::VariableDeclaration(v) => {
                self.var_list(id, F::Init, v, K::VarDeclList, v.span);
            }
            other => {
                if let Some(t) = other.as_assignment_target() {
                    self.target(id, F::Init, t);
                }
            }
        }
    }

    fn export_list(&mut self, p: u32, f: F, span: Span, specifiers: &[ExportSpecifier<'_>], source: Option<&StringLiteral<'_>>) {
        let id = self.push(p, K::ExportDecl, f, span);
        let named = self.push(id, K::NamedExports, F::Clause, span);
        for s in specifiers {
            let n = self.push(named, K::ExportSpec, F::Element, s.span);
            if s.local.span() != s.exported.span() {
                self.module_name(n, F::PropertyName, &s.local);
            }
            self.module_name(n, F::Name, &s.exported);
        }
        if let Some(src) = source {
            self.string(id, F::Module, src);
        }
    }

    fn module_block(&mut self, id: u32, b: &TSModuleBlock<'_>) {
        let n = self.push(id, K::ModuleBlock, F::Body, b.span);
        for d in &b.directives {
            self.directive(n, d);
        }
        self.stmts(n, &b.body);
    }

    fn namespace(&mut self, p: u32, f: F, m: &TSNamespaceDeclaration<'_>) {
        let id = self.push(p, K::ModuleDecl, f, m.span);
        match &m.body {
            TSNamespaceDeclarationBody::TSModuleBlock(b) => self.module_block(id, b),
            TSNamespaceDeclarationBody::TSNamespaceDeclaration(inner) => self.namespace(id, F::Body, inner),
        }
    }

    fn external_module(&mut self, p: u32, f: F, m: &TSExternalModuleDeclaration<'_>) {
        let id = self.push(p, K::ModuleDecl, f, m.span);
        if let Some(b) = &m.body {
            self.module_block(id, b);
        }
    }

    fn module_name(&mut self, p: u32, f: F, n: &ModuleExportName<'_>) {
        match n {
            ModuleExportName::IdentifierName(i) => {
                self.ident(p, f, i.span, i.name.as_str());
            }
            ModuleExportName::IdentifierReference(i) => {
                self.ident(p, f, i.span, i.name.as_str());
            }
            ModuleExportName::StringLiteral(s) => {
                self.string(p, f, s);
            }
        }
    }

    fn import(&mut self, p: u32, f: F, x: &ImportDeclaration<'_>) {
        let id = self.push(p, K::ImportDecl, f, x.span);
        if let Some(list) = &x.specifiers {
            let mut named = None;
            // the clause: the default name, then `{...}` or `* as ns`
            for s in list {
                match s {
                    ImportDeclarationSpecifier::ImportDefaultSpecifier(d) => {
                        self.ident(id, F::Name, d.local.span, d.local.name.as_str());
                    }
                    ImportDeclarationSpecifier::ImportNamespaceSpecifier(n) => {
                        let ns = self.push(id, K::NamespaceImport, F::Clause, n.span);
                        self.ident(ns, F::Name, n.local.span, n.local.name.as_str());
                    }
                    ImportDeclarationSpecifier::ImportSpecifier(s) => {
                        let group = *named.get_or_insert_with(|| self.push(id, K::NamedImports, F::Clause, s.span));
                        let n = self.push(group, K::ImportSpec, F::Element, s.span);
                        if s.imported.span() != s.local.span {
                            self.module_name(n, F::PropertyName, &s.imported);
                        }
                        self.ident(n, F::Name, s.local.span, s.local.name.as_str());
                    }
                }
            }
            self.flag(id, MODIFIERS);
        }
        self.string(id, F::Module, &x.source);
    }
}

fn split_default<'a, 'b>(pat: &'b BindingPattern<'a>) -> (&'b BindingPattern<'a>, Option<&'b Expression<'a>>) {
    match pat {
        BindingPattern::AssignmentPattern(a) => (&a.left, Some(&a.right)),
        other => (other, None),
    }
}
