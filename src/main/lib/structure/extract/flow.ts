/**
 * Flow extraction (driver): for every endpoint, the ordered steps its handler takes, found by walking the handler in
 * source order and inlining project functions (depth and size bounded). Static only: no code is run, no types are used.
 *
 * Two phases. A function is first turned into a cached template (its own steps, calls to other project functions left
 * as `callref`s). Then a template is instantiated per call site: callrefs are expanded with the depth, cycle and size
 * limits, steps get stable ids (D3) that include the call-site path, and leaf noise is dropped.
 */
import type * as T from "typescript"
import { relative } from "node:path"
import {
  idOfKey, LOGIC_LIMITS,
  type CodeItem, type Evidence, type Flow, type FlowExit, type FlowStep,
} from "../../../../shared/structure"
import type { TableInfo } from "./drizzle"
import { makeCalls } from "./flow-calls"
import { makeDb, type DbDescr } from "./flow-db"
import { makeExits } from "./flow-exits"
import { makeExternal, type ExternalCall } from "./flow-external"
import { makeQueue, type ConsumerRef, type QueueRef } from "./flow-queue"
import type { ExtractCtx, FnLike } from "./types"
import { toPosix } from "./walk"

// A template step is a FlowStep without id/children resolved, or a callref. Loosely typed on purpose: it is internal.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Tpl = Record<string, any> & { kind: string }

type Place = "body" | "query" | "params" | "header"

interface Term {
  kind: "exit" | "respond" | "plain"
  exit?: FlowExit
  /** Further statuses of a ternary status (they only show up in `outcomes`). */
  extra?: number[]
  /** `return <value>` (a plain return without a value is not worth a branch). */
  valued?: boolean
  /** The terminal step that was pushed (respond / throw); a branch takes it over as its exit. */
  step?: Tpl
}

interface St {
  file: string
  fnSym: string
  ctxNames: Set<string>
  pending: number | null
  loop: boolean
  visited: Set<T.Node>
}

export interface ConsumerFlowInfo {
  queue: string
  queueKind: "queue" | "topic" | "event"
  name: string
  /** Repo-relative file and line of the consumer registration. */
  file: string
  line: number
  /** Repo-relative file of the consumer function, when it is a project function. */
  fnFile: string | null
}

export interface FlowExtraction {
  flows: Flow[]
  /** endpoint key -> repo-relative file of its handler. */
  handlerFiles: Map<string, string>
  consumers: ConsumerFlowInfo[]
  truncated: boolean
}

const ITER_METHODS = new Set(["map", "forEach", "reduce", "filter", "flatMap", "some", "every", "find", "findIndex", "reduceRight", "sort"])
const PLACE_OF_VALIDATOR: Record<string, Place | undefined> = { json: "body", form: "body", query: "query", param: "params", header: "header" }
const REQ_PLACE = /\.req\.(param|query|json|parseBody|header|queries|valid)\(/
const DIRECT_REQ: Record<string, Place> = { param: "params", params: "params", query: "query", queries: "query", json: "body", parseBody: "body", formData: "body", header: "header", text: "body" }
const VALIDATOR_NAMES = new Set(["zValidator", "validator", "sValidator", "vValidator", "tbValidator", "arktypeValidator"])
const STEP_LABEL_MAX = LOGIC_LIMITS.label

const placeOfName = (name: string): Place | null => (/json|body/i.test(name) ? "body" : /query/i.test(name) ? "query" : /param/i.test(name) ? "params" : null)
const cut = (s: string, n = STEP_LABEL_MAX) => (s.length > n ? s.slice(0, n) : s)

export async function extractFlows(
  ctx: ExtractCtx,
  endpoints: CodeItem[],
  tables: TableInfo[],
  opts: { expired: () => boolean; tick: () => Promise<void> },
): Promise<FlowExtraction> {
  const { ts, ast, project } = ctx
  const exits = makeExits(ctx)
  const db = makeDb(ctx, tables)
  const ext = makeExternal(ctx)
  const queue = makeQueue(ctx)
  const calls = makeCalls(ctx)
  const rel = (file: string) => toPosix(relative(ctx.root, file))

  const summaries = new Map<FnLike, Tpl[]>()
  const effectMemo = new Map<FnLike, boolean>()
  let fnCount = 0
  let fnExhausted = false

  // ---------------------------------------------------------------------------------------------------------
  // templates
  // ---------------------------------------------------------------------------------------------------------
  const mk = (kind: string, label: string, node: T.Node, st: St, extra: Record<string, unknown> = {}, confidence: "exact" | "inexact" = "exact"): Tpl => ({
    kind, label: cut(label),
    evidence: [{ file: rel(st.file), line: ast.lineOf(node) } as Evidence],
    confidence, ...(st.loop ? { inLoop: true } : {}), ...extra,
  })

  const markVisited = (st: St, nodes: readonly T.Node[]) => { for (const n of nodes) st.visited.add(n) }

  function summaryOf(fn: FnLike): Tpl[] {
    const hit = summaries.get(fn)
    if (hit) return hit
    if (fnCount >= LOGIC_LIMITS.fnBudget || opts.expired()) {
      fnExhausted = true
      return []
    }
    fnCount++
    summaries.set(fn, [])
    const tpl = buildFn(fn)
    summaries.set(fn, tpl)
    return tpl
  }

  const fnSymbol = (fn: FnLike): string => {
    if (ts.isFunctionDeclaration(fn) && fn.name) return fn.name.text
    if (ts.isMethodDeclaration(fn) && ts.isIdentifier(fn.name)) return fn.name.text
    const p = fn.parent
    if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text
    if (p && ts.isPropertyAssignment(p)) return ast.propKey(p.name) ?? "anonymous"
    return "anonymous"
  }

  function stateFor(fn: FnLike): St {
    const first = fn.parameters[0]
    return {
      file: toPosix(fn.getSourceFile().fileName), fnSym: fnSymbol(fn),
      ctxNames: new Set(first && ts.isIdentifier(first.name) ? [first.name.text] : []),
      pending: null, loop: false, visited: new Set(),
    }
  }

  function buildFn(fn: FnLike): Tpl[] {
    const body = (fn as T.FunctionLikeDeclaration).body
    if (!body) return []
    const st = stateFor(fn)
    if (!ts.isBlock(body)) {
      const out: Tpl[] = []
      handleReturn(body, body, st, out)
      return out
    }
    return walkStatements(body.statements, st).steps
  }

  /** Whether a function summary contains anything that would show up (memoised, cycle safe). */
  function hasEffect(fn: FnLike, stack: FnLike[] = []): boolean {
    const memo = effectMemo.get(fn)
    if (memo !== undefined) return memo
    if (stack.includes(fn)) return false
    const check = (steps: readonly Tpl[]): boolean =>
      steps.some((s) => {
        if (s.kind === "callref") return hasEffect(s.fn as FnLike, [...stack, fn])
        if (s.kind === "branch") return check(s.then ?? []) || check(s.else ?? []) || !!s.exit
        if (s.kind === "tx") return check(s.steps ?? [])
        return true
      })
    const r = check(summaryOf(fn))
    if (stack.length === 0) effectMemo.set(fn, r)
    return r
  }

  // ---- input recognition (the stage-1 forms) ----
  function inputPlace(call: T.CallExpression, st: St): { place: Place; inexact?: boolean } | null {
    const callee = ast.unwrap(call.expression)
    const args = call.arguments
    const a0 = args[0] && ast.unwrap(args[0])
    if (ts.isIdentifier(callee)) {
      const name = callee.text
      const m = /^parse(Json|Body|Query|Params)$/.exec(name)
      if (m && a0 && ts.isIdentifier(a0) && st.ctxNames.has(a0.text) && args[1]) return { place: m[1] === "Query" ? "query" : m[1] === "Params" ? "params" : "body" }
      if (name === "parseData" && args.length >= 2 && args.slice(1).some((a) => REQ_PLACE.test(a.getText()))) {
        const t = args.slice(1).map((a) => REQ_PLACE.exec(a.getText())?.[1]).find(Boolean)
        return { place: t === "param" ? "params" : t === "query" ? "query" : t === "header" ? "header" : "body" }
      }
      if (a0 && ts.isIdentifier(a0) && st.ctxNames.has(a0.text) && args.length >= 2 && !/^(set|get)$/.test(name)) {
        const place = placeOfName(name)
        const schemaArg = args[1] && ast.unwrap(args[1])
        if (place && schemaArg && (ts.isIdentifier(schemaArg) || ts.isPropertyAccessExpression(schemaArg))) return { place }
      }
      return null
    }
    if (ts.isPropertyAccessExpression(callee)) {
      const name = callee.name.text
      const recv = ast.unwrap(callee.expression)
      const isReq = ts.isPropertyAccessExpression(recv) && recv.name.text === "req" && ts.isIdentifier(ast.unwrap(recv.expression)) && st.ctxNames.has((ast.unwrap(recv.expression) as T.Identifier).text)
      if (isReq) {
        if (name === "valid") {
          const target = project.constString(args[0])
          const place = target ? PLACE_OF_VALIDATOR[target] : undefined
          return place ? { place } : null
        }
        const place = DIRECT_REQ[name]
        if (place) return { place, ...(name === "formData" || name === "parseBody" ? { inexact: true } : {}) }
        return null
      }
      if (/^(safeParse|parse|parseAsync|safeParseAsync)$/.test(name) && args.some((a) => REQ_PLACE.test(a.getText()))) {
        const t = args.map((a) => REQ_PLACE.exec(a.getText())?.[1]).find(Boolean)
        return { place: t === "param" ? "params" : t === "query" ? "query" : t === "header" ? "header" : "body" }
      }
    }
    return null
  }

  // ---- expressions ----
  function visitAll(nodes: readonly T.Node[], st: St, out: Tpl[]) {
    for (const n of nodes) visit(n, st, out)
  }

  function callbackSteps(fn: FnLike, st: St, loop: boolean): Tpl[] {
    const body = (fn as T.FunctionLikeDeclaration).body
    if (!body) return []
    const saved = st.loop
    st.loop = st.loop || loop
    const out: Tpl[] = []
    if (ts.isBlock(body)) out.push(...walkStatements(body.statements, st).steps)
    else visit(body, st, out)
    st.loop = saved
    return out
  }

  function fnArg(arg: T.Node | undefined): FnLike | null {
    if (!arg) return null
    const f = ast.fnOfExpr(arg)
    if (f) return f
    const e = ast.unwrap(arg)
    if (ts.isIdentifier(e)) return project.resolveIdent(e, e.text)?.fn ?? null
    return null
  }

  function visit(node: T.Node | undefined, st: St, out: Tpl[]) {
    if (!node) return
    const n = ast.unwrap(node)
    if (st.visited.has(n)) return
    if (ts.isCallExpression(n)) return visitCall(n, st, out)
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isClassExpression(n) || ts.isClassDeclaration(n)) return
    if (ts.isTypeNode(n)) return
    ts.forEachChild(n, (c) => visit(c, st, out))
  }

  function emitDb(d: DbDescr, node: T.Node, st: St, out: Tpl[]) {
    markVisited(st, d.chain)
    out.push(mk("db", d.label, node, st, {
      op: d.op, tables: d.tables, ...(d.columns ? { columns: d.columns } : {}), ...(d.where ? { where: d.where } : {}),
      ...(d.joins ? { joins: d.joins } : {}), ...(d.raw ? { raw: true } : {}),
    }, d.inexact ? "inexact" : "exact"))
    visitAll(d.args, st, out)
  }

  function visitCall(n: T.CallExpression, st: St, out: Tpl[]) {
    const callee = ast.unwrap(n.expression)

    // transactions and batches: `db.transaction(cb)`, `db.batch([...])` (the handle is never special-cased)
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "transaction") {
      const cb = fnArg(n.arguments[0])
      if (cb) {
        visit(callee.expression, st, out)
        out.push(mk("tx", "transaction", n, st, { steps: callbackSteps(cb, st, false) }))
        return
      }
    }
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "batch" && n.arguments[0] && ts.isArrayLiteralExpression(ast.unwrap(n.arguments[0]))) {
      const arr = ast.unwrap(n.arguments[0]) as T.ArrayLiteralExpression
      const inner: Tpl[] = []
      visitAll(arr.elements, st, inner)
      if (inner.some((s) => s.kind === "db")) {
        out.push(mk("tx", "batch", n, st, { steps: inner }))
        return
      }
      out.push(...inner)
      return
    }

    // db chains
    const m = db.classify(n)
    if (m) {
      if ("skip" in m) { markVisited(st, m.chain); return }
      emitDb(m, n, st, out)
      return
    }

    // Promise.all([...]) and friends keep their element order
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Promise" && /^(all|allSettled|race|any)$/.test(callee.name.text)) {
      visitAll(n.arguments, st, out)
      return
    }

    // iteration callbacks: the body runs in a loop
    if (ts.isPropertyAccessExpression(callee) && ITER_METHODS.has(callee.name.text)) {
      const cb = n.arguments.length > 0 ? ast.fnOfExpr(n.arguments[0]) : undefined
      if (cb) {
        visit(callee.expression, st, out)
        out.push(...callbackSteps(cb, st, true))
        visitAll(n.arguments.slice(1), st, out)
        return
      }
    }

    // inputs
    const inp = inputPlace(n, st)
    if (inp) {
      out.push(mk("input", `input ${inp.place}`, n, st, { place: inp.place, ...(inp.inexact ? { inexact: true } : {}) }))
      return
    }

    // outgoing calls
    const e = ext.detect(n)
    if (e) {
      visit(ts.isPropertyAccessExpression(callee) ? callee.expression : undefined, st, out)
      visitAll(n.arguments, st, out)
      out.push(externalStep(e, n, st))
      return
    }
    const q = queue.publish(n)
    if (q) {
      visitAll(n.arguments, st, out)
      out.push(queueStep("publish", q, n, st))
      return
    }

    // project function calls
    const target = calls.resolveCallee(n)
    if (target) {
      visitAll(n.arguments, st, out)
      out.push(mk("callref", `${target.name}()`, n, st, { fn: target.fn, name: target.name, file: target.file, line: ast.lineOf(target.fn) }))
      return
    }

    if (ts.isPropertyAccessExpression(callee)) visit(callee.expression, st, out)
    else if (!ts.isIdentifier(callee)) visit(callee, st, out)
    visitAll(n.arguments, st, out)
  }

  const externalStep = (e: ExternalCall, node: T.Node, st: St): Tpl =>
    mk("external", e.label, node, st, {
      service: e.service, client: e.client, ...(e.httpMethod ? { httpMethod: e.httpMethod } : {}),
      ...(e.urlTemplate ? { urlTemplate: e.urlTemplate } : {}), hostKnown: e.hostKnown,
    })

  const queueStep = (kind: "publish" | "consume", q: QueueRef, node: T.Node, st: St): Tpl => mk(kind, q.label, node, st, { queue: q.queue })

  // ---- statements ----
  const effectKinds = new Set(["db", "external", "publish", "call", "callref", "throw", "respond", "tx", "input", "branch"])
  const hasStepOfKind = (steps: readonly Tpl[], kinds: Set<string>): boolean =>
    steps.some((s) => kinds.has(s.kind) || hasStepOfKind(s.steps ?? [], kinds) || hasStepOfKind(s.then ?? [], kinds) || hasStepOfKind(s.else ?? [], kinds))

  function errorBody(call: T.Node | undefined): { code?: string; message?: string } {
    if (!call) return {}
    const c = ast.unwrap(call)
    if (!ts.isCallExpression(c)) return {}
    const body = c.arguments[0]
    const err = body ? ast.objectProp(body, "error") : undefined
    if (!err) return {}
    const asString = project.constString(err)
    if (asString !== null) return { code: asString.slice(0, 80) }
    const code = project.constString(ast.objectProp(err, "code"))
    const message = project.constString(ast.objectProp(err, "message"))
    return { ...(code ? { code: code.slice(0, 80) } : {}), ...(message ? { message: message.slice(0, 160) } : {}) }
  }

  function handleReturn(expr: T.Node | undefined, node: T.Node, st: St, out: Tpl[]): Term {
    const r = exits.respondOf(expr, st.ctxNames, st.pending)
    if (r && expr) {
      const call = ast.unwrap(expr) as T.CallExpression
      markVisited(st, [call])
      visitAll(call.arguments, st, out)
      const step = mk("respond", `respond ${r.statuses.join("/") || "?"}`, node, st, { statuses: r.statuses }, r.unknown ? "inexact" : "exact")
      out.push(step)
      const first = r.statuses[0]
      if (first !== undefined && first >= 400) {
        const exit: FlowExit = { status: first, errorKind: "response", ...errorBody(expr) }
        return { kind: "exit", exit, extra: r.statuses.slice(1), step }
      }
      return { kind: "respond", step }
    }
    if (expr) visit(expr, st, out)
    return { kind: "plain", valued: !!expr }
  }

  function walkStmt(stmt: T.Statement | undefined, st: St): { steps: Tpl[]; term: Term | null } {
    if (!stmt) return { steps: [], term: null }
    return walkStatements(ts.isBlock(stmt) ? stmt.statements : [stmt], st)
  }

  function makeBranch(cond: string, node: T.Node, th: { steps: Tpl[]; term: Term | null }, el: { steps: Tpl[]; term: Term | null } | null, st: St): Tpl | null {
    const elseSteps = el && el.steps.length > 0 ? el.steps : undefined
    if (th.term) {
      const t = th.term
      if (t.kind === "exit" && t.step) {
        const pre = th.steps.filter((s) => s !== t.step)
        const exit = t.exit!
        return mk("branch", cond, node, st, { cond: cut(cond, LOGIC_LIMITS.cond), then: pre, ...(elseSteps ? { else: elseSteps } : {}), exit, _extra: t.extra ?? [], _exitStep: t.step }, exit.status === null && exit.errorKind === "custom" ? "inexact" : "exact")
      }
      if (t.kind === "respond") return mk("branch", cond, node, st, { cond: cut(cond, LOGIC_LIMITS.cond), then: th.steps, ...(elseSteps ? { else: elseSteps } : {}) })
      if (t.kind === "plain") {
        if (!t.valued && th.steps.length === 0 && !elseSteps) return null
        return mk("branch", cond, node, st, { cond: cut(cond, LOGIC_LIMITS.cond), then: th.steps, ...(elseSteps ? { else: elseSteps } : {}) })
      }
    }
    if (th.steps.length === 0 && !elseSteps) return null
    return mk("branch", cond, node, st, { cond: cut(cond, LOGIC_LIMITS.cond), then: th.steps, ...(elseSteps ? { else: elseSteps } : {}) })
  }

  function walkStatements(stmts: readonly T.Statement[], st: St): { steps: Tpl[]; term: Term | null } {
    const out: Tpl[] = []
    let term: Term | null = null
    for (const s of stmts) {
      if (ts.isVariableStatement(s)) {
        for (const d of s.declarationList.declarations) {
          if (!d.initializer) continue
          const raw = db.classifyRawStatement(d.initializer)
          if (raw) emitDb(raw, d.initializer, st, out)
          else visit(d.initializer, st, out)
        }
      } else if (ts.isExpressionStatement(s)) {
        const e = ast.unwrap(s.expression)
        const raw = db.classifyRawStatement(e)
        if (raw) { emitDb(raw, e, st, out); continue }
        if (ts.isCallExpression(e)) {
          const callee = ast.unwrap(e.expression)
          if (ts.isPropertyAccessExpression(callee) && callee.name.text === "status" && ts.isIdentifier(ast.unwrap(callee.expression)) && st.ctxNames.has((ast.unwrap(callee.expression) as T.Identifier).text)) {
            st.pending = project.constNumber(e.arguments[0])
            continue
          }
        }
        visit(e, st, out)
      } else if (ts.isReturnStatement(s)) {
        term = handleReturn(s.expression, s, st, out)
        break
      } else if (ts.isThrowStatement(s)) {
        const exit = exits.exitOfThrown(s.expression)
        const step = mk("throw", `throw ${exit.code ?? exit.status ?? exit.message ?? "error"}`, s, st, { exit }, exit.status === null && exit.errorKind === "custom" ? "inexact" : "exact")
        out.push(step)
        term = { kind: "exit", exit, step }
        break
      } else if (ts.isIfStatement(s)) {
        visit(s.expression, st, out)
        const th = walkStmt(s.thenStatement, st)
        const el = s.elseStatement ? walkStmt(s.elseStatement, st) : null
        const cond = ast.oneLine(s.expression, 160)
        const b = makeBranch(cond, s, th, el, st)
        if (b) out.push(b)
        else if (th.term) { /* a bare `return;` guard with nothing around it */ }
        if (th.term && el?.term) term = th.term
      } else if (ts.isBlock(s)) {
        const inner = walkStatements(s.statements, st)
        out.push(...inner.steps)
        if (inner.term) { term = inner.term; break }
      } else if (ts.isTryStatement(s)) {
        const body = walkStatements(s.tryBlock.statements, st)
        out.push(...body.steps)
        if (s.catchClause) {
          const c = walkStatements(s.catchClause.block.statements, st)
          if (hasStepOfKind(c.steps, new Set(["respond", "throw"])) || c.term) {
            // i18n-ignore: machine condition label, the UI shows a note or its own wording
            const b = makeBranch("catch", s.catchClause, c, null, st)
            if (b) out.push(b)
          }
        }
        if (body.term) { term = body.term; break }
      } else if (ts.isForStatement(s) || ts.isForOfStatement(s) || ts.isForInStatement(s) || ts.isWhileStatement(s) || ts.isDoStatement(s)) {
        if (ts.isForStatement(s)) { visit(s.initializer, st, out); visit(s.condition, st, out) }
        else if (ts.isForOfStatement(s) || ts.isForInStatement(s)) visit(s.expression, st, out)
        else visit(s.expression, st, out)
        const saved = st.loop
        st.loop = true
        out.push(...walkStmt(s.statement, st).steps)
        st.loop = saved
      } else if (ts.isSwitchStatement(s)) {
        visit(s.expression, st, out)
        const clauses = s.caseBlock.clauses.map((c) => walkStatements(c.statements, st).steps)
        const nonEmpty = clauses.filter((c) => c.length > 0)
        if (nonEmpty.length > 0) {
          const rest = nonEmpty.slice(1).flat()
          out.push(mk("branch", `switch (${ast.oneLine(s.expression, 100)})`, s, st, {
            cond: cut(`switch (${ast.oneLine(s.expression, 100)})`, LOGIC_LIMITS.cond), then: nonEmpty[0]!.slice(0, LOGIC_LIMITS.stepsPerFlow),
            ...(rest.length ? { else: rest.slice(0, LOGIC_LIMITS.stepsPerFlow) } : {}),
          }))
        }
      } else if (ts.isLabeledStatement(s)) {
        out.push(...walkStmt(s.statement, st).steps)
      }
    }
    return { steps: out, term }
  }

  // ---------------------------------------------------------------------------------------------------------
  // middleware
  // ---------------------------------------------------------------------------------------------------------
  interface MwInfo { role: "authn" | "authz" | "other"; exits: FlowExit[]; args?: string[]; line: number; file: string; resolved: boolean }
  const mwCache = new Map<string, MwInfo>()

  function looksLikeMiddleware(fn: FnLike): boolean {
    const body = (fn as T.FunctionLikeDeclaration).body
    return fn.parameters.length >= 2 && !!body && /\bnext\s*\(/.test(body.getText())
  }

  function innerMiddleware(factory: FnLike): FnLike | null {
    let found: FnLike | null = null
    const body = (factory as T.FunctionLikeDeclaration).body
    if (!body) return null
    ast.walk(body, (n) => {
      if (found) return
      if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && looksLikeMiddleware(n)) found = n
    })
    return found
  }

  function collectExits(fn: FnLike): FlowExit[] {
    const body = (fn as T.FunctionLikeDeclaration).body
    if (!body) return []
    const first = fn.parameters[0]
    const names = new Set(first && ts.isIdentifier(first.name) ? [first.name.text] : [])
    const found: FlowExit[] = []
    const add = (e: FlowExit) => { if (!found.some((f) => f.status === e.status && f.code === e.code && f.message === e.message) && found.length < 10) found.push(e) }
    ast.walk(body, (n) => {
      if (ts.isThrowStatement(n)) add(exits.exitOfThrown(n.expression))
      else if (ts.isReturnStatement(n) && n.expression) {
        const r = exits.respondOf(n.expression, names, null)
        const s = r?.statuses[0]
        if (r && s !== undefined && s >= 400) add({ status: s, errorKind: "response", ...errorBody(n.expression) })
      }
    })
    return found
  }

  function middlewareInfo(name: string, anchor: T.Node, endpointFile: string): MwInfo {
    const key = `${endpointFile}#${name}`
    const hit = mwCache.get(key)
    if (hit) return hit
    const unresolved: MwInfo = { role: "other", exits: [], line: 0, file: "", resolved: false }
    let info = unresolved
    if (/^[A-Za-z_$][\w$]*$/.test(name)) {
      const imp = project.importOf(anchor.getSourceFile().fileName, name)
      const external = imp && !project.isProjectSpec(anchor.getSourceFile().fileName, imp.spec)
      const decl = project.resolveIdent(anchor, name) ?? project.findGlobalDecl(name)
      if (external && !decl) info = { role: "other", exits: [], line: 0, file: "", resolved: true }
      else if (decl) {
        let mw: FnLike | null = null
        let args: string[] | undefined
        if (decl.fn) mw = looksLikeMiddleware(decl.fn) ? decl.fn : innerMiddleware(decl.fn)
        else if (decl.init) {
          const init = ast.unwrap(decl.init)
          if (ts.isCallExpression(init)) {
            const c = ast.unwrap(init.expression)
            const factory = ts.isIdentifier(c) ? project.resolveIdent(c, c.text)?.fn : undefined
            const strs = init.arguments.map((a) => project.constString(a)).filter((v): v is string => v !== null)
            if (strs.length) args = strs.slice(0, 10).map((s) => s.slice(0, 80))
            if (factory) mw = looksLikeMiddleware(factory) ? factory : innerMiddleware(factory)
            else if (ts.isIdentifier(c) && c.text === "createMiddleware") mw = ast.fnOfExpr(init.arguments[0]) ?? null
          }
        }
        if (mw) {
          const ex = collectExits(mw)
          const role = ex.some((e) => e.status === 401) ? "authn" : ex.some((e) => e.status === 403) ? "authz" : "other"
          info = { role, exits: ex, ...(args ? { args } : {}), line: ast.lineOf(decl.node), file: toPosix(decl.file), resolved: true }
        }
      }
    }
    mwCache.set(key, info)
    return info
  }

  // ---------------------------------------------------------------------------------------------------------
  // instantiation
  // ---------------------------------------------------------------------------------------------------------
  interface IC {
    flowKey: string
    inputs: Map<string, { schemaRef?: string; fieldCount?: number }>
    outputs: Map<number, string>
    count: number
    truncated: boolean
    inexact: boolean
    extra: Map<string, number[]>
  }
  interface LC { scope: string; fnSym: string; ord: Map<string, number>; depth: number; stack: FnLike[] }

  const targetOf = (t: Tpl): string => {
    switch (t.kind) {
      case "db": return `${t.op}:${(t.tables as string[]).join(",")}`
      case "call": case "callref": return String(t.name ?? t.fn)
      case "external": return `${t.service}:${t.httpMethod ?? ""}:${t.urlTemplate ?? ""}`
      case "publish": case "consume": return String(t.queue)
      case "branch": return String(t.cond)
      case "respond": return (t.statuses as number[]).join(",")
      case "throw": return `${t.exit?.code ?? ""}:${t.exit?.status ?? ""}`
      case "input": return String(t.place)
      case "middleware": return String(t.name)
      default: return t.kind
    }
  }

  const stripInternal = (t: Tpl): Tpl => {
    const { _extra, _exitStep, ...rest } = t
    void _extra
    void _exitStep
    return rest as Tpl
  }

  function instList(list: readonly Tpl[], ic: IC, lc: LC): FlowStep[] {
    const out: FlowStep[] = []
    for (const t of list) {
      if (ic.count >= LOGIC_LIMITS.stepsPerFlow) { ic.truncated = true; break }
      const idFor = (kind: string, target: string) => {
        const k = `${kind}|${target}`
        const o = lc.ord.get(k) ?? 0
        lc.ord.set(k, o + 1)
        return idOfKey(`${lc.scope}|${lc.fnSym}|${k}|${o}`)
      }
      if (t.kind === "callref") {
        const fn = t.fn as FnLike
        const name = String(t.name)
        const base = { label: cut(`${name}()`), evidence: t.evidence as Evidence[], confidence: t.confidence as "exact" | "inexact", ...(t.inLoop ? { inLoop: true } : {}), kind: "call" as const, fn: name, file: rel(String(t.file)), line: Number(t.line) }
        if (lc.stack.includes(fn)) {
          ic.count++
          out.push({ ...base, id: idFor("call", name), steps: [], recursive: true })
          continue
        }
        if (lc.depth >= LOGIC_LIMITS.callDepth) {
          if (hasEffect(fn)) {
            ic.count++
            out.push({ ...base, id: idFor("call", name), steps: [], truncated: true })
          }
          continue
        }
        const id = idFor("call", name)
        const children = instList(summaryOf(fn), ic, { scope: `${lc.scope}/${id}`, fnSym: name, ord: new Map(), depth: lc.depth + 1, stack: [...lc.stack, fn] })
        if (children.length === 0) continue
        if (children.every((c) => c.kind === "input")) { out.push(...children); continue }
        if (ic.count >= LOGIC_LIMITS.stepsPerFlow) { ic.truncated = true; break }
        ic.count++
        out.push({ ...base, id, steps: children })
        continue
      }
      const id = idFor(t.kind, targetOf(t))
      const t2 = stripInternal(t)
      ic.count++
      if (t.confidence === "inexact") ic.inexact = true
      if (t.kind === "input") {
        const info = ic.inputs.get(String(t.place))
        const label = `${t.place}${info?.schemaRef ? ` ${info.schemaRef}` : ""}`
        out.push({ ...(t2 as object), id, label: cut(label), ...(info?.schemaRef ? { schemaRef: info.schemaRef } : {}), ...(info?.fieldCount !== undefined ? { fieldCount: info.fieldCount } : {}) } as FlowStep)
      } else if (t.kind === "respond") {
        const first = (t.statuses as number[]).find((s) => ic.outputs.has(s))
        out.push({ ...(t2 as object), id, ...(first !== undefined ? { schemaRef: ic.outputs.get(first) } : {}) } as FlowStep)
      } else if (t.kind === "branch") {
        const then = instList(t.then ?? [], ic, lc)
        const els = t.else ? instList(t.else, ic, lc) : undefined
        if (t._extra?.length) ic.extra.set(id, t._extra as number[])
        const hadContent = (t.then ?? []).length > 0 || (t.else ?? []).length > 0
        if (then.length === 0 && !(els && els.length) && !t.exit && hadContent) { ic.count--; continue }
        const step: Record<string, unknown> = { ...(t2 as object), id, then, ...(els && els.length ? { else: els } : {}) }
        // the template's `else` holds unexpanded calls (syntax nodes): when nothing of it is left it must not stay
        if (!els?.length) delete step.else
        out.push(step as unknown as FlowStep)
      } else if (t.kind === "tx") {
        const steps = instList(t.steps ?? [], ic, lc)
        if (steps.length === 0) { ic.count--; continue }
        out.push({ ...(t2 as object), id, steps } as FlowStep)
      } else out.push({ ...(t2 as object), id } as FlowStep)
    }
    return out
  }

  function walkFinal(steps: readonly FlowStep[], visitor: (s: FlowStep) => void) {
    for (const s of steps) {
      visitor(s)
      if (s.kind === "call" || s.kind === "tx") walkFinal(s.steps, visitor)
      else if (s.kind === "branch") { walkFinal(s.then, visitor); if (s.else) walkFinal(s.else, visitor) }
    }
  }

  function assembleFlow(key: string, entry: Flow["entry"], steps: FlowStep[], ic: IC): Flow {
    // dedupe input steps by place (document order) and drop calls that held only duplicates
    const seen = new Set<string>()
    const dedupe = (list: FlowStep[]): FlowStep[] => {
      const res: FlowStep[] = []
      for (const s of list) {
        if (s.kind === "input") { if (seen.has(s.place)) continue; seen.add(s.place); res.push(s); continue }
        if (s.kind === "call" || s.kind === "tx") {
          const inner = dedupe(s.steps)
          if (inner.length === 0 && !(s.kind === "call" && (s.recursive || s.truncated))) continue
          res.push({ ...s, steps: inner } as FlowStep)
        } else if (s.kind === "branch") {
          const then = dedupe(s.then)
          const els = s.else ? dedupe(s.else) : undefined
          res.push({ ...s, then, ...(els && els.length ? { else: els } : {}) } as FlowStep)
        } else res.push(s)
      }
      return res
    }
    const finalSteps = dedupe(steps)
    const outcomes: Flow["outcomes"] = []
    const push = (o: Flow["outcomes"][number]) => { if (outcomes.length < 60 && !outcomes.some((p) => p.status === o.status && p.code === o.code && p.stepId === o.stepId)) outcomes.push(o) }
    walkFinal(finalSteps, (s) => {
      if (s.kind === "respond") for (const status of s.statuses) push({ status, stepId: s.id, error: status >= 400 })
      else if (s.kind === "throw") push({ status: s.exit.status, ...(s.exit.code ? { code: s.exit.code } : {}), stepId: s.id, error: true })
      else if (s.kind === "branch" && s.exit) {
        push({ status: s.exit.status, ...(s.exit.code ? { code: s.exit.code } : {}), stepId: s.id, error: true })
        for (const extra of ic.extra.get(s.id) ?? []) push({ status: extra, stepId: s.id, error: extra >= 400 })
      }
    })
    let inexact = ic.inexact
    walkFinal(finalSteps, (s) => { if (s.confidence === "inexact") inexact = true })
    return { key, entry, steps: finalSteps, outcomes, truncated: ic.truncated, inexact }
  }

  // ---------------------------------------------------------------------------------------------------------
  // flows
  // ---------------------------------------------------------------------------------------------------------
  const flows: Flow[] = []
  const handlerFiles = new Map<string, string>()
  let truncated = false
  let n = 0
  for (const endpoint of endpoints) {
    if (endpoint.kind !== "endpoint") continue
    if (opts.expired()) { truncated = true; break }
    if (++n % 10 === 0) await opts.tick()
    const refs = ctx.handlers.get(endpoint.key)
    const handler = refs?.[refs.length - 1]
    // a branch of a hand-written dispatcher has no function of its own to summarise
    if (!handler || handler.body) continue
    try {
      const details = endpoint.details ?? {}
      const inputs = new Map<string, { schemaRef?: string; fieldCount?: number }>()
      for (const i of details.inputs ?? []) inputs.set(i.in, { ...(i.schemaRef ? { schemaRef: i.schemaRef } : {}), ...(i.fields ? { fieldCount: i.fields.length } : {}) })
      const outputs = new Map<number, string>()
      for (const o of details.outputs ?? []) if (o.schemaRef) outputs.set(o.status, o.schemaRef)
      const ic: IC = { flowKey: endpoint.key, inputs, outputs, count: 0, truncated: false, inexact: false, extra: new Map() }
      const handlerFile = toPosix(handler.file)
      handlerFiles.set(endpoint.key, rel(handlerFile))
      const scopeBase = endpoint.key
      const lc: LC = { scope: scopeBase, fnSym: fnSymbol(handler.fn), ord: new Map(), depth: 0, stack: [handler.fn] }

      const mwSteps: FlowStep[] = []
      const ord = new Map<string, number>()
      for (const name of details.middleware ?? []) {
        if (VALIDATOR_NAMES.has(name)) continue
        if (ic.count >= LOGIC_LIMITS.stepsPerFlow) { ic.truncated = true; break }
        const info = middlewareInfo(name, handler.fn, handlerFile)
        const o = ord.get(name) ?? 0
        ord.set(name, o + 1)
        ic.count++
        const evidence: Evidence[] = info.file ? [{ file: rel(info.file), line: info.line }] : endpoint.evidence.slice(0, 1)
        const step: FlowStep = {
          id: idOfKey(`${endpoint.key}|middleware|${name}|${o}`), kind: "middleware", label: cut(name), evidence, name: name.slice(0, 120),
          ...(info.args ? { args: info.args } : {}), role: info.role, ...(info.exits.length ? { exits: info.exits } : {}),
          confidence: info.resolved ? "exact" : "inexact",
        }
        mwSteps.push(step)
      }

      const body = instList(summaryOf(handler.fn), ic, lc)
      const all = [...mwSteps, ...body]
      // validated inputs the handler never reads by name (zValidator, c.req.valid) come first, as the validator ran first
      const present = new Set<string>()
      walkFinal(all, (s) => { if (s.kind === "input") present.add(s.place) })
      const prefix: FlowStep[] = []
      for (const i of details.inputs ?? []) {
        if (present.has(i.in) || !(i.schemaRef || i.inexact)) continue
        if (ic.count >= LOGIC_LIMITS.stepsPerFlow) { ic.truncated = true; break }
        ic.count++
        prefix.push({
          id: idOfKey(`${endpoint.key}|input|${i.in}|0`), kind: "input", label: cut(`${i.in}${i.schemaRef ? ` ${i.schemaRef}` : ""}`), place: i.in,
          ...(i.schemaRef ? { schemaRef: i.schemaRef } : {}), ...(i.fields ? { fieldCount: i.fields.length } : {}),
          evidence: endpoint.evidence.slice(0, 1), confidence: i.inexact ? "inexact" : "exact",
        })
      }
      const steps = [...mwSteps, ...prefix, ...body]
      const flow = assembleFlow(endpoint.key, { kind: "endpoint", endpoint: endpoint.key }, steps, ic)
      if (fnExhausted) flow.truncated = true
      flows.push(flow)
    } catch (error) {
      ctx.warn(`${endpoint.evidence[0]?.file ?? endpoint.key}: flow not extracted (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  if (fnExhausted) {
    truncated = true
    ctx.warn(`Truncated: more than ${LOGIC_LIMITS.fnBudget} functions to summarise, later flows are partial`)
  }

  // ---- consumer flows (queue workers) ----
  const consumers: ConsumerFlowInfo[] = []
  const consumerFlows = new Set<string>()
  let consumerRefs: ConsumerRef[] = []
  try { consumerRefs = queue.scanConsumers() } catch { consumerRefs = [] }
  for (const c of consumerRefs) {
    const fnFile = c.fn ? rel(toPosix(c.fn.getSourceFile().fileName)) : null
    consumers.push({ queue: c.queue, queueKind: c.queueKind, name: c.name, file: rel(c.file), line: ast.lineOf(c.node), fnFile })
    const key = `worker:${c.queue}`
    if (!c.fn || consumerFlows.has(key) || opts.expired()) continue
    consumerFlows.add(key)
    try {
      const ic: IC = { flowKey: key, inputs: new Map(), outputs: new Map(), count: 0, truncated: false, inexact: false, extra: new Map() }
      const lc: LC = { scope: key, fnSym: fnSymbol(c.fn), ord: new Map(), depth: 0, stack: [c.fn] }
      const steps = instList(summaryOf(c.fn), ic, lc).filter((s) => s.kind !== "input" && s.kind !== "respond")
      flows.push(assembleFlow(key, { kind: "consumer", queue: c.queue }, steps, ic))
    } catch { /* a consumer flow is a bonus: never fatal */ }
  }

  return { flows, handlerFiles, consumers, truncated }
}
