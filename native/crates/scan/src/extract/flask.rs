//! `extract/flask.ts`: `@app.route`, `@bp.get`, `add_url_rule`, Blueprint url_prefix and register_blueprint chains.
use super::py_parse::{PyFile, func_of_decorator, read_string_list, resolve_str, sibling_decorators, split_args};
use super::py_registry::{PyRegistry, PyRoutes, RouteHit, emit_routes};
use crate::jsre;

fn is_verb(n: &str) -> bool {
    matches!(n, "get" | "post" | "put" | "patch" | "delete")
}

pub fn extract_flask(reg: &PyRegistry) -> PyRoutes {
    let mut hits = Vec::new();
    for (index, file) in reg.files.iter().enumerate() {
        let flask_file = jsre!(r"(^|\n)\s*(?:from|import)\s+flask\b").is_match(&file.text) && !jsre!(r"(^|\n)\s*(?:from|import)\s+(?:fastapi|starlette)\b").is_match(&file.text);
        let accepts = |v: Option<(usize, &str)>| match v.and_then(|v| reg.var(v)) {
            Some(v) => v.ctor == "Flask" || v.ctor == "Blueprint",
            None => flask_file,
        };
        for (at, d) in file.decorators.iter().enumerate() {
            if (d.name != "route" && !is_verb(&d.name)) || d.target.is_empty() {
                continue;
            }
            let v = reg.resolve_var(index, &d.target);
            if !accepts(v) {
                continue;
            }
            let a = split_args(&d.args);
            let Some(path) = resolve_str(a.pos.first().copied().or_else(|| a.kw.get("rule").copied()), &file.consts) else { continue };
            let methods = if d.name == "route" { read_string_list(a.kw.get("methods").copied(), &file.consts).unwrap_or_else(|| vec!["GET".into()]) } else { vec![d.name.to_uppercase()] };
            let func = func_of_decorator(file, d);
            hits.push(RouteHit {
                file: index,
                line: d.line,
                func,
                methods,
                path,
                summary: func.and_then(|f| file.funcs()[f].doc.clone()),
                prefixes: reg.prefixes(v),
                middleware: func.map(|f| sibling_decorators(file, f, at)).unwrap_or_default(),
            });
        }
        for call in &file.rules {
            let v = reg.resolve_var(index, &call.target);
            if !accepts(v) {
                continue;
            }
            let a = split_args(&call.args);
            let Some(path) = resolve_str(a.pos.first().copied().or_else(|| a.kw.get("rule").copied()), &file.consts) else { continue };
            let view = a
                .kw
                .get("view_func")
                .copied()
                .or_else(|| a.pos.get(2).copied())
                .or_else(|| a.pos.get(1).copied().filter(|p| resolve_str(Some(p), &file.consts).is_none()));
            let mut methods = read_string_list(a.kw.get("methods").copied(), &file.consts);
            let plain = view.filter(|v| jsre!(r"^[A-Za-z_]\w*$").is_match(v));
            let func = plain.and_then(|p| file.funcs().iter().position(|f| f.name == p && f.indent == 0));
            let class = view.and_then(|v| jsre!(r"^([A-Za-z_]\w*)\.as_view\(").captures(v));
            if let Some(c) = class
                && methods.is_none()
            {
                methods = class_view_methods(file, &c[1]);
            }
            hits.push(RouteHit {
                file: index,
                line: call.line,
                func,
                methods: methods.filter(|m| !m.is_empty()).unwrap_or_else(|| vec!["GET".into()]),
                path,
                summary: func.and_then(|f| file.funcs()[f].doc.clone()),
                prefixes: reg.prefixes(v),
                middleware: Vec::new(),
            });
        }
    }
    emit_routes(reg.files, &hits)
}

/// HTTP methods a MethodView class defines (its get/post/... methods).
fn class_view_methods(file: &PyFile, cls: &str) -> Option<Vec<String>> {
    let c = file.classes().iter().find(|x| x.name == cls)?;
    let funcs = file.funcs();
    let own = &funcs[funcs.partition_point(|f| f.line <= c.line)..funcs.partition_point(|f| f.line - 1 <= c.body_to)];
    let indent = own.first()?.indent;
    let out: Vec<String> = own.iter().filter(|f| f.indent == indent && is_verb(&f.name)).map(|f| f.name.to_uppercase()).collect();
    (!out.is_empty()).then_some(out)
}
