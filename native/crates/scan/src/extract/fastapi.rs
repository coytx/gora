//! `extract/fastapi.ts`: `@app.get`, `@router.<method>`, `api_route`, APIRouter(prefix) and include_router chains.
use super::py_parse::{func_of_decorator, read_string_list, resolve_str, sibling_decorators, split_args};
use super::py_registry::{PyRegistry, PyRoutes, RouteHit, emit_routes};
use crate::jsre;

pub fn extract_fastapi(reg: &PyRegistry) -> PyRoutes {
    let mut hits = Vec::new();
    for (index, file) in reg.files.iter().enumerate() {
        let fast_file = jsre!(r"(^|\n)\s*(?:from|import)\s+(?:fastapi|starlette)\b").is_match(&file.text);
        for (at, d) in file.decorators.iter().enumerate() {
            let verb = matches!(d.name.as_str(), "get" | "post" | "put" | "patch" | "delete" | "head" | "options");
            if (!verb && d.name != "api_route") || d.target.is_empty() {
                continue;
            }
            let v = reg.resolve_var(index, &d.target);
            let accepted = match v.and_then(|v| reg.var(v)) {
                Some(v) => v.ctor == "FastAPI" || v.ctor == "APIRouter",
                None => fast_file,
            };
            if !accepted {
                continue;
            }
            let a = split_args(&d.args);
            let Some(path) = resolve_str(a.pos.first().copied().or_else(|| a.kw.get("path").copied()), &file.consts) else { continue };
            let methods = if d.name == "api_route" { read_string_list(a.kw.get("methods").copied(), &file.consts).unwrap_or_else(|| vec!["GET".into()]) } else { vec![d.name.to_uppercase()] };
            let func = func_of_decorator(file, d);
            hits.push(RouteHit {
                file: index,
                line: d.line,
                func,
                methods,
                path,
                prefixes: reg.prefixes(v),
                summary: resolve_str(a.kw.get("summary").copied(), &file.consts).or_else(|| func.and_then(|f| file.funcs()[f].doc.clone())),
                middleware: func.map(|f| sibling_decorators(file, f, at)).unwrap_or_default(),
            });
        }
    }
    emit_routes(reg.files, &hits)
}
