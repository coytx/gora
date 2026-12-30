//! `extract/flow-calls.ts`: which project function a call runs (plain identifiers, `ns.fn`, `obj.method` of object literals).
use super::types::{Ctx, NodeRef};
use crate::ast::K;

pub struct Callee {
    pub func: NodeRef,
    /// Display name of the function (`submitOrder`, `orders.create`).
    pub name: String,
    /// The file that holds the function (as the TypeScript code reports it: the declaring file).
    pub file: u32,
}

pub fn resolve_callee(ctx: &Ctx, call: NodeRef) -> Option<Callee> {
    let sf = ctx.sf(call);
    let callee = sf.unwrap_expr(sf.expr(call.n)?);
    let at = call.at(callee);
    if let Some(name) = sf.ident_text(callee) {
        let d = ctx.project.resolve_ident(at, name)?;
        return Some(Callee { func: d.func?, name: name.to_owned(), file: d.node.f });
    }
    if sf.kind(callee) == K::PropAccess {
        let object = sf.expr(callee).and_then(|o| sf.ident_text(o))?;
        let m = ctx.project.member_decl(at)?;
        let name = format!("{object}.{}", sf.text_of(sf.name(callee)?));
        return Some(Callee { func: m.func?, name, file: m.file });
    }
    None
}
