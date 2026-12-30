//! Cases ported from the old tests that need no golden folder, and hostile input.
use gora_scan::extract::project::{share_budget, share_items};
use gora_scan::groups::{GroupMatchItem, GroupMatcher, GroupSet, StoredGroup, glob_to_regex, parse_groups_state, pick_group_set};
use gora_scan::keys::{endpoint_suffix_match, path_shape, slug, table_key};
use gora_scan::mini_yaml::parse_yaml;
use gora_scan::repo_layout::{GitFileKind, normalise_remote, origin_of_config, parse_git_file};
use gora_scan::{ExtractOptions, MemFs, NodeFs, ProjectExtractOptions, UnitTexts, extract_project, extract_structure};
use serde_json::{Value, json};

fn scan(files: &[(&str, &str)]) -> gora_scan::ExtractResult {
    let fs = MemFs { root: "/mem".into(), files: files.iter().map(|(r, t)| ((*r).to_owned(), (*t).to_owned())).collect() };
    extract_structure(&ExtractOptions::new("/mem", &fs)).unwrap()
}

#[test]
fn keys() {
    assert_eq!(slug("  My API_v2 "), "my-api-v2");
    assert_eq!(table_key("public.Audit_Log"), "table:auditlog");
    assert_eq!(path_shape("/users/:id"), path_shape("/users/{userId}"));
    assert!(endpoint_suffix_match("endpoint:GET /orders/{}", "endpoint:GET /api/v1/orders/{}"));
    assert!(!endpoint_suffix_match("endpoint:GET /", "endpoint:GET /api/"));
    assert!(!endpoint_suffix_match("endpoint:a/GET /x", "endpoint:b/GET /x"));
}

#[test]
fn groups() {
    let set = GroupSet {
        rev: 1,
        set_at: 5.0,
        groups: vec![
            StoredGroup { name: "P2P".into(), summary: String::new(), members: vec!["table:deals".into()], patterns: vec!["/api/p2p/*".into()] },
            StoredGroup { name: "Writes".into(), summary: String::new(), members: vec![], patterns: vec!["POST /api/*".into(), "audit*".into()] },
        ],
    };
    let m = GroupMatcher::new(&set);
    let item = |key, kind, name, path, method| GroupMatchItem { key, kind, name, path, method };
    assert_eq!(m.group_of(&item("x", "endpoint", "", Some("/api/p2p"), Some("GET"))), Some("P2P"));
    assert_eq!(m.group_of(&item("x", "endpoint", "", Some("/API/P2P/deals?x=1"), Some("GET"))), Some("P2P"));
    assert_eq!(m.group_of(&item("x", "endpoint", "", Some("/api/users"), Some("post"))), Some("Writes"));
    assert_eq!(m.group_of(&item("x", "endpoint", "", Some("/api/users"), Some("GET"))), None);
    assert_eq!(m.group_of(&item("table:deals", "table", "deals", None, None)), Some("P2P"));
    assert_eq!(m.group_of(&item("table:auditlog", "table", "audit_log", None, None)), Some("Writes"));
    assert_eq!(m.group_of(&item("l", "link", "audit", None, None)), None);
    assert!(glob_to_regex("a.b*").unwrap().is_match("A.Bcd"));
    assert!(!glob_to_regex("a.b").unwrap().is_match("axb"));

    let mut state = parse_groups_state(&json!({ "v": 1, "sets": { "": set.to_json() } }));
    assert_eq!(pick_group_set(Some(&state), Some("api"), 1).map(|s| s.rev), Some(1));
    assert!(pick_group_set(Some(&state), Some("api"), 2).is_none());
    assert_eq!(state.save_set(None, Vec::new(), 9.0).rev, 2);
    assert!(parse_groups_state(&json!({ "v": 2, "sets": {} })).sets.is_empty());
    assert!(parse_groups_state(&json!({ "v": 1, "sets": {}, "extra": 1 })).sets.is_empty());
}

#[test]
fn sharing_the_budgets() {
    assert_eq!(share_budget(&[0, 0], 3000).0, [1500, 1500]);
    assert_eq!(share_budget(&[100, 10], 3000).0, [150, 150]);
    assert_eq!(share_items(&[5000, 10], &[0.5, 0.5], 4000, 200), [3990, 10]);
}

#[test]
fn git_files() {
    assert_eq!(parse_git_file("gitdir: /x/repo/.git/worktrees/a\n").unwrap().1, GitFileKind::Worktree);
    assert_eq!(parse_git_file("gitdir: ../.git/modules/lib").unwrap().1, GitFileKind::Submodule);
    assert_eq!(normalise_remote("git@github.com:Acme/Shop.git"), "github.com/acme/shop");
    assert_eq!(normalise_remote("ssh://git@host:22/a/b.git/"), "host:22/a/b");
    assert_eq!(origin_of_config("[remote \"up\"]\nurl=x\n[remote \"origin\"]\r\n url = https://github.com/a/b\r\n").as_deref(), Some("github.com/a/b"));
}

#[test]
fn hostile_input_is_bounded() {
    let deep = "(".repeat(200_000);
    let chain = format!("const a = {}1;\n", "1 + ".repeat(200_000));
    let prefix = format!("const a = {}1;\n", "!".repeat(200_000));
    let elses = "if (a) {} else ".repeat(50_000);
    let garbage = ") } ] , ; . ' \" ` /* ${ \n".repeat(20_000);
    for text in [&deep, &chain, &prefix, &elses, &garbage] {
        let r = scan(&[("a.ts", text), ("b.tsx", text), ("c.js", text)]);
        assert!(r.items.is_empty());
    }
    let py = format!("from flask import Flask\napp = Flask(__name__)\n{}{}{}", "@app.route(\n".repeat(20_000), "x.add_url_rule((((\n".repeat(20_000), "def f(\n".repeat(20_000));
    let sql = "create table a (\n".repeat(30_000);
    scan(&[("a.py", &py), ("a.sql", &sql), ("b.py", &"\"\"\"".repeat(100_000)), ("schema.prisma", &"model A {".repeat(20_000))]);
    assert_eq!(parse_yaml(&"- \n".repeat(100_000)), None);
    assert_eq!(parse_yaml(&format!("a: {}", "[".repeat(100_000))), Some(json!({ "a": "[".repeat(100_000) })));
    parse_yaml(&"- ".repeat(100_000));
}

#[test]
fn a_route_and_its_table() {
    let r = scan(&[(
        "src/app.ts",
        "import { Hono } from 'hono'\nimport { pgTable, text } from 'drizzle-orm/pg-core'\nexport const users = pgTable('users', { id: text('id').primaryKey() })\nexport const app = new Hono()\napp.get('/users/:id', async (c) => c.json(await db.select().from(users)))\n",
    )]);
    let keys: Vec<&str> = r.items.iter().filter_map(|i| i.get("key").and_then(Value::as_str)).collect();
    assert_eq!(keys, ["endpoint:GET /users/{}", "table:users", "link:endpoint:GET /users/{}>reads>table:users"]);
    assert_eq!(r.stacks, ["hono", "drizzle"]);
    assert!(!r.logic_unserialisable);
}

#[test]
fn an_unexpanded_else_is_flagged() {
    let r = scan(&[("r.ts", "import { Hono } from 'hono'\nfunction log(m) { console.log(m) }\nexport const r = new Hono()\nr.post('/x', async (c) => { if (c.req.query('a')) { return c.json({}, 400) } else { log('no') }\n return c.json({}) })\n")]);
    assert!(r.logic_unserialisable);
}

/// With two services the TypeScript refresh throws here (checked against the original); so does this one.
#[test]
fn an_unexpanded_else_fails_a_multi_unit_refresh() {
    let root = std::env::temp_dir().join(format!("gora-scan-multi-{}", std::process::id()));
    for s in ["a", "b"] {
        std::fs::create_dir_all(root.join(format!("apps/{s}/src"))).unwrap();
        std::fs::write(root.join(format!("apps/{s}/package.json")), format!("{{\"name\":\"{s}\",\"dependencies\":{{\"hono\":\"1\"}}}}")).unwrap();
        std::fs::write(root.join(format!("apps/{s}/src/r.ts")), "import { Hono } from 'hono'\nfunction log(m) { console.log(m) }\nexport const r = new Hono()\nr.post('/x', async (c) => { if (c.req.query('a')) { return c.json({}, 400) } else { log('no') }\n return c.json({}) })\n").unwrap();
    }
    std::fs::write(root.join("package.json"), "{\"name\":\"root\",\"workspaces\":[\"apps/*\"]}").unwrap();
    let path = root.to_string_lossy().into_owned();
    let options = ProjectExtractOptions::new(ExtractOptions::new(&path, &NodeFs), UnitTexts::english());
    let out = extract_project(options).unwrap();
    let _ = std::fs::remove_dir_all(&root);
    assert_eq!(out.err().as_deref(), Some("Maximum call stack size exceeded"));
}

#[test]
fn marker_lines_are_a_merge_conflict_only_between_tokens() {
    use gora_scan::ast::{ScriptKind, parse};
    let read = |text: &str| {
        let sf = parse(text.to_owned(), ScriptKind::Tsx).unwrap();
        (sf.children(0).count(), sf.error_line)
    };
    // a banner comment and a template hold text, not markers
    assert_eq!(read("/* ====\n   title\n============================================ */\nexport const after = 1\n"), (1, None));
    assert_eq!(read("const t = `\n=======\n<<<<<<< x\n`\nconst b = 1\n"), (2, None));
    assert_eq!(read("const a = <div>\n=======\n</div>\nconst b = 1\n"), (2, None));
    // also in a file that is broken somewhere else: what follows the lines stays, as TypeScript keeps it
    for text in ["/*\n=======\n*/\nconst b = )\nconst c = 1\n", "const t = `\n=======\n`\nconst x = f(\nconst c = 1\n", "/*\n=======\n*/\nconst x = f(\nconst c = 1\n"] {
        let sf = parse(text.to_owned(), ScriptKind::Tsx).unwrap();
        assert!(sf.children(0).any(|n| sf.get_text(n).contains("const c = 1")), "{text:?}");
        assert!(sf.source().contains("======="), "nothing was blanked as a marker: {text:?}");
    }
    // between tokens they are what the TypeScript scanner makes of them
    assert_eq!(read("const a = 1\n<<<<<<< HEAD\nconst b = 2\n=======\nconst c = 3\n>>>>>>> x\nconst d = 4\n"), (3, Some(2)));
    assert_eq!(read("const a = 1\n=======\nconst b = 2\n"), (1, Some(2)));
    assert_eq!(read("/* a */\n<<<<<<< x\nconst b = 2\n"), (1, Some(2)));
}
