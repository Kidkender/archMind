/**
 * Effect analysis of a controller method body, used to drop authorization
 * findings that cannot be gaps (research/laravel-scan, second triage pass):
 *
 * - Caller variables: `$user = auth()->user()` / `$contact = auth()->guard('contact')->user()`.
 *   Expressions built on them identify the caller just like `auth()->user()` itself, until
 *   the variable is assigned something else.
 * - Foreign writes: a handler that also writes a record other than the caller's is not
 *   authorized by its write to the caller.
 * - Pure handlers: no write, no dispatch, no service call and no call fed with request
 *   data other than a read-only predicate (`checkDomainAvailable(request()->input(…))`).
 *   Such a handler can only answer from the caller's own context, config or constants.
 */
import type Parser from "tree-sitter"

/** An expression that yields the caller: auth()->user(), auth()->guard('x')->user(), $request->user(), Auth::id()… */
export const CALLER_EXPR_RE =
  /auth\(\)(->guard\([^)]*\))?->(user|id)\(\)|Auth::(guard\([^)]*\)->)?(user|id)\(\)|\$request->user\(\)|request\(\)->user\(\)|\$this->user\(\)/

const CALLER_ASSIGN_RE = new RegExp(`^(${CALLER_EXPR_RE.source})$`)

// A parent shared with other users (`$user->company`), and the keys that point at one.
const SHARED_PARENT_RE = /^(company|companies|account|team|teams|organi[sz]ation|tenant|workspace|vault|vaults|group|project|currentTeam)$/i
const SHARED_KEY_RE = /^(company|account|team|tenant|organi[sz]ation|workspace|group|project)_id$/

/**
 * What a local variable holds: the caller, a record reached through one of the
 * caller's own relations (`$user->posts()->find($id)`), or anything else.
 */
type VarOrigin = "caller" | "owned" | "other"

interface Range { start: number; end: number }
interface VarDef { name: string; origin: VarOrigin; at: number; block: Range; fn: Range }

const contains = (r: Range, at: number): boolean => r.start <= at && at < r.end
const rangeOf = (n: Parser.SyntaxNode): Range => ({ start: n.startIndex, end: n.endIndex })

/**
 * Assignments of a method body, looked up by position: `$user` can be the caller on
 * one line and `User::find($id)` on the next, so a name alone says nothing.
 */
export class CallerVars {
  private readonly defs: VarDef[] = []

  add(def: VarDef): void {
    this.defs.push(def)
  }

  /** Origin of `name` at source position `at`. Any reaching non-caller value wins. */
  origin(name: string, at: number): VarOrigin {
    const reaching = this.defs
      .filter((d) => d.name === name && d.at <= at && contains(d.fn, at))
      .sort((a, b) => b.at - a.at)
    let seen: VarOrigin | null = null
    for (const d of reaching) {
      if (d.origin === "other") return "other"
      seen = seen !== null && seen !== d.origin ? "owned" : d.origin
      // Assigned in a block that encloses the use: earlier values cannot reach it.
      if (contains(d.block, at)) return seen
    }
    return seen ?? "other"
  }
}

const FUNCTION_NODE_RE = /^(anonymous_function|arrow_function)/
const BRANCH_NODE_RE =
  /^(compound_statement|if_statement|else_clause|else_if_clause|case_statement|default_statement|for_statement|foreach_statement|while_statement|do_statement|conditional_expression|match_conditional_expression|match_default_expression)$/

/**
 * Every assignment in the body with its origin. `callerParams` are parameters known
 * to receive the caller (`$this->activate($user)`).
 */
export function collectCallerVars(body: Parser.SyntaxNode | null, callerParams: string[] = []): CallerVars {
  const vars = new CallerVars()
  if (!body) return vars
  const whole = rangeOf(body)
  for (const name of callerParams) vars.add({ name, origin: "caller", at: body.startIndex, block: whole, fn: whole })

  const addOther = (node: Parser.SyntaxNode, block: Range, fn: Range): void => {
    if (node.type === "variable_name") vars.add({ name: node.text, origin: "other", at: node.endIndex, block, fn })
    for (const child of node.children as Parser.SyntaxNode[]) addOther(child, block, fn)
  }

  const walk = (node: Parser.SyntaxNode, block: Range, fn: Range): void => {
    if (FUNCTION_NODE_RE.test(node.type)) block = fn = rangeOf(node)
    else if (BRANCH_NODE_RE.test(node.type)) block = rangeOf(node)

    for (const child of node.children as Parser.SyntaxNode[]) walk(child, block, fn)

    if (node.type === "assignment_expression" || node.type === "reference_assignment_expression") {
      const left  = node.childForFieldName("left")
      const right = node.childForFieldName("right")
      if (!left || !right) return
      if (left.type === "variable_name") {
        // `$user = false;` before the real assignment: nothing can be written through it
        if (/^(null|false)$/i.test(right.text)) return
        vars.add({ name: left.text, origin: exprOrigin(right, vars), at: node.endIndex, block, fn })
      } else if (left.type === "list_literal") {
        addOther(left, block, fn)
      }
    } else if (node.type === "simple_parameter") {
      const name = node.childForFieldName("name")
      if (name) addOther(name, block, fn)
    }
  }

  // `foreach ($users as $user)` rebinds $user for the loop body. Recorded first, at the
  // position of the variable, so it precedes every use in the body.
  const walkForeach = (node: Parser.SyntaxNode, fn: Range): void => {
    if (FUNCTION_NODE_RE.test(node.type)) fn = rangeOf(node)
    if (node.type === "foreach_statement") {
      let bound = false
      for (const child of node.children as Parser.SyntaxNode[]) {
        if (child.type === ")") break
        if (bound) addOther(child, rangeOf(node), fn)
        if (child.type === "as") bound = true
      }
    }
    for (const child of node.children as Parser.SyntaxNode[]) walkForeach(child, fn)
  }

  walkForeach(body, whole)
  walk(body, whole, whole)
  return vars
}

// Query-builder steps that stay on the relation they started from.
const SAME_RECORD_STEPS_RE =
  /^(\??->(where\w*|find\w*|first\w*|sole|latest|oldest|orderBy\w*|with|withTrashed|create|make|updateOrCreate)\u0001)*$/

function exprOrigin(node: Parser.SyntaxNode, vars: CallerVars): VarOrigin {
  if (node.type === "assignment_expression") {
    const right = node.childForFieldName("right")
    return right ? exprOrigin(right, vars) : "other"
  }
  if (node.type === "variable_name") return vars.origin(node.text, node.startIndex)
  if (CALLER_ASSIGN_RE.test(node.text.replace(/\s+/g, ""))) return "caller"

  const chain = callerChain(node, vars)
  if (!chain) return "other"
  let rest = node.text.slice(chain.matched.length).replace(/\s+/g, "")
  if (!chain.rel || /^(fresh|refresh)$/.test(chain.rel)) return chain.rel && rest === "" ? "caller" : "other"
  if (SHARED_PARENT_RE.test(chain.rel)) return "other"
  // Collapse argument lists so that only the chain itself is left to check.
  for (let prev = ""; prev !== rest; ) {
    prev = rest
    rest = rest.replace(/\([^()]*\)/g, "\u0001")
  }
  return SAME_RECORD_STEPS_RE.test(rest) ? "owned" : "other"
}

/** The node mentions the caller: a caller expression, or a variable holding the caller there. */
export function mentionsCaller(node: Parser.SyntaxNode, vars: CallerVars): boolean {
  if (CALLER_EXPR_RE.test(node.text)) return true
  return (node.text.match(/\$\w+/g) ?? []).some((v) => vars.origin(v, node.startIndex) === "caller")
}

const REL_SUFFIX = "(?![\\w])(?:\\s*\\??->\\s*(?<rel>\\w+)\\s*\\(\\))?"
const CALLER_CHAIN_RE = new RegExp(`^(?:${CALLER_EXPR_RE.source})${REL_SUFFIX}`)
const VAR_CHAIN_RE = new RegExp(`^(?<head>\\$\\w+)${REL_SUFFIX}`)

/** The node starts with the caller, optionally followed by ONE relation call (`rel`). */
function callerChain(node: Parser.SyntaxNode, vars: CallerVars): { matched: string; rel?: string } | null {
  let m = node.text.match(CALLER_CHAIN_RE)
  if (!m) {
    m = node.text.match(VAR_CHAIN_RE)
    if (!m || vars.origin(m.groups!.head, node.startIndex) !== "caller") return null
  }
  return { matched: m[0], rel: m.groups?.rel }
}

/**
 * Column of a filter on the caller's own key: `->whereClientId(<caller>->client_id)`,
 * `->where('user_id', auth()->id())`. Shared keys (company_id, account_id…) return null:
 * other users of the same company still match.
 */
export function callerKeyColumn(call: Parser.SyntaxNode, vars: CallerVars): string | null {
  const name = call.childForFieldName("name")?.text ?? ""
  const args = call.childForFieldName("arguments")
  if (!args) return null
  const col = /^where[A-Z]\w*Id$/.test(name)
    ? name.slice(5).replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()       // whereClientId → client_id
    : name === "where" ? (args.text.match(/^\(\s*['"]([\w.]+)['"]/)?.[1]?.split(".").pop() ?? "") : ""
  return /_id$/.test(col) && !SHARED_KEY_RE.test(col) && mentionsCaller(args, vars) ? col : null
}

/**
 * A write through the caller's own record or relation (`auth()->user()->update()`,
 * `$user->tokens()->delete()`) → its label. Null through a shared parent
 * (`$user->company->update()`), which still needs a role check.
 */
export function callerWrite(call: Parser.SyntaxNode, vars: CallerVars): string | null {
  const chain = callerChain(call, vars)
  if (!chain || SHARED_PARENT_RE.test(chain.rel ?? "")) return null
  // `$user->company->update()` reaches a shared parent through a property, not a call
  const nextProp = call.text.slice(chain.matched.length).match(/^\s*\??->\s*(\w+)\b(?!\s*\()/)?.[1] ?? ""
  if (SHARED_PARENT_RE.test(nextProp)) return null
  const name = call.childForFieldName("name")?.text ?? ""
  return chain.rel ? `${chain.rel}()->${name}` : name
}

// ---- Writes to records that are not the caller's --------------------------

const CALL_NODES = new Set(["member_call_expression", "nullsafe_member_call_expression", "scoped_call_expression"])

const RECORD_WRITES = new Set([
  "save", "saveQuietly", "saveOrFail", "update", "updateQuietly", "updateOrCreate", "updateOrInsert",
  "delete", "deleteQuietly", "forceDelete", "restore", "destroy",
  "create", "createQuietly", "createMany", "firstOrCreate", "insert", "insertGetId", "insertOrIgnore", "upsert",
  "increment", "decrement", "attach", "detach", "sync", "syncWithoutDetaching", "toggle",
])

// Stores that hold no model records: clearing the caller's session or old avatar.
const NON_RECORD_STORE_RE = /^((Cache|Session|Cookie|Storage|File|Log|Redis)::|(session|cache|cookie)\(|\$request->session\()/

/**
 * True when the body writes a record that is not provably the caller's. Writing the
 * caller's own row authorizes that write only: invoiceninja's SMS `confirm` saves
 * `$user` but also the account shared by the whole company.
 */
export function hasForeignWrite(node: Parser.SyntaxNode, vars: CallerVars): boolean {
  if (CALL_NODES.has(node.type) && RECORD_WRITES.has(node.childForFieldName("name")?.text ?? "") && isForeign(node, vars)) {
    return true
  }
  return (node.children as Parser.SyntaxNode[]).some((child) => hasForeignWrite(child, vars))
}

function isForeign(call: Parser.SyntaxNode, vars: CallerVars): boolean {
  const target = call.childForFieldName("object")
  if (target?.text === "$this") return false // same-class helper: its body is checked on its own
  if (callerWrite(call, vars) !== null) return false
  if (target?.type === "variable_name" && vars.origin(target.text, target.startIndex) === "owned") return false
  if (NON_RECORD_STORE_RE.test(call.text) && !REQUEST_RE.test(callArgs(call))) return false
  // X::where('user_id', auth()->id())->update(…): only the caller's rows
  for (let step = target; step && CALL_NODES.has(step.type); step = step.childForFieldName("object")) {
    if (callerKeyColumn(step, vars)) return false
  }
  return true
}

/** Parameters of `helper` that receive the caller at every `$this->name(…)` call in `body`. */
export function callerParamsOf(
  helper: Parser.SyntaxNode,
  name: string,
  body: Parser.SyntaxNode,
  vars: CallerVars,
): string[] {
  const calls: Parser.SyntaxNode[][] = []
  const walk = (node: Parser.SyntaxNode): void => {
    if (
      node.type === "member_call_expression" &&
      node.childForFieldName("object")?.text === "$this" &&
      node.childForFieldName("name")?.text === name
    ) {
      const args = (node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[]
      calls.push(args.filter((a) => a.type === "argument"))
    }
    for (const child of node.children as Parser.SyntaxNode[]) walk(child)
  }
  walk(body)
  if (calls.length === 0) return []

  const params = ((helper.childForFieldName("parameters")?.namedChildren ?? []) as Parser.SyntaxNode[])
    .map((p) => p.childForFieldName("name")?.text)
    .filter((p): p is string => p !== undefined)
  return params.filter((_, i) =>
    calls.every((args) => {
      const arg = args[i]
      // A named argument (`user: $x`) does not follow the parameter order.
      if (!arg || arg.childForFieldName("name")) return false
      const value = arg.firstNamedChild
      return !!value && exprOrigin(value, vars) === "caller"
    }),
  )
}

// ---- Pure handler -------------------------------------------------------

// Methods that change state, whoever they are called on.
const WRITE_METHODS = new Set([
  "save", "saveQuietly", "update", "updateQuietly", "delete", "deleteQuietly", "forceDelete", "restore",
  "create", "createQuietly", "createMany", "insert", "insertGetId", "insertOrIgnore", "upsert",
  "updateOrCreate", "updateOrInsert", "firstOrCreate", "destroy", "truncate",
  "increment", "decrement", "incrementQuietly", "decrementQuietly", "touch", "push",
  "attach", "detach", "sync", "syncWithoutDetaching", "toggle", "associate", "dissociate",
  "put", "forever", "forget", "flush", "pull", "remember", "rememberForever", "add",
  "dispatch", "dispatchSync", "dispatchNow", "dispatchAfterResponse", "chain", "batch",
  "send", "sendNow", "queue", "later", "notify", "notifyNow", "broadcast", "fire",
  "store", "storeAs", "storePublicly", "move", "copy", "write", "writeStream", "append", "prepend",
  "execute", "handle", "run", "process", "perform", "charge", "refund", "pay", "post",
])

// Global functions that change state.
const WRITE_FUNCTIONS = new Set([
  "dispatch", "dispatch_sync", "event", "broadcast", "cache", "session", "info", "logger",
  "file_put_contents", "fwrite", "fputs", "unlink", "rename", "copy", "mkdir", "rmdir", "touch",
  "mail", "exec", "shell_exec", "system", "passthru", "proc_open", "popen", "curl_exec",
  "dispatch_now", "retry",
])

// A call fed with request data may only be one of these: predicates that answer a
// question (checkDomainAvailable, isValid, exists…) or response builders. The prefix must
// be a whole word: cancelOrder is not can…, checkout not check…, issueRefund not is…,
// withdraw not with…. checkIn/checkOut and …AndSave/…OrCreate change state as well.
const READ_PREDICATE_RE =
  /^(?!check(In|Out)(?![a-z]))(?!\w*(And|Or)(Save|Store|Create|Update|Delete|Remove|Send|Dispatch)(?![a-z]))((check|is|has|can|exists|validate|validated|valid|contains|matches|json|view|header|with|withHeaders|noContent|response|ctrans|trans)(?![a-z])|make$|__$)/

const REQUEST_RE = /\$request\b|request\(\)|Request::|Input::|\$this->(input|validated|all)\(/

const escapeVar = (v: string): string => v.replace(/\$/g, "\\$")

function requestDerived(text: string, requestVars: Set<string>): boolean {
  if (REQUEST_RE.test(text)) return true
  for (const v of requestVars) {
    if (new RegExp(`${escapeVar(v)}(?![\\w])`).test(text)) return true
  }
  return false
}

/** Local variables holding request data or a route parameter (any method parameter). */
function collectRequestVars(method: Parser.SyntaxNode): Set<string> {
  const vars = new Set<string>()
  const params = method.childForFieldName("parameters")
  for (const p of (params?.namedChildren ?? []) as Parser.SyntaxNode[]) {
    const name = p.childForFieldName("name")?.text
    if (name) vars.add(name)
  }
  const body = method.childForFieldName("body")
  // Propagate through assignments until no new variable appears.
  let grew = true
  while (grew && body) {
    grew = false
    const walk = (node: Parser.SyntaxNode): void => {
      if (node.type === "assignment_expression") {
        const left  = node.childForFieldName("left")
        const right = node.childForFieldName("right")
        if (left?.type === "variable_name" && right && !vars.has(left.text) && requestDerived(right.text, vars)) {
          vars.add(left.text)
          grew = true
        }
      }
      for (const child of node.children as Parser.SyntaxNode[]) walk(child)
    }
    walk(body)
  }
  return vars
}

const callArgs = (node: Parser.SyntaxNode): string => node.childForFieldName("arguments")?.text ?? ""

/**
 * True when the method (and the same-class helpers it calls) has no side effect and
 * makes no call with request data other than a read-only predicate.
 */
export function isPureHandler(method: Parser.SyntaxNode, helpers: Parser.SyntaxNode[]): boolean {
  for (const m of [method, ...helpers]) {
    const body = m.childForFieldName("body")
    if (!body) continue
    // A helper's parameters count as request data: the caller may pass it on.
    if (!bodyIsPure(body, collectRequestVars(m))) return false
  }
  return true
}

function bodyIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  switch (node.type) {
    case "member_call_expression":
    case "nullsafe_member_call_expression":
    case "scoped_call_expression": {
      const name = node.childForFieldName("name")?.text ?? ""
      const target = node.childForFieldName("object") ?? node.childForFieldName("scope")
      const onRequest = !!target && /^(\$request|request\(\))$/.test(target.text)
      if (!onRequest) {
        if (WRITE_METHODS.has(name)) return false
        if (requestDerived(callArgs(node), requestVars) && !READ_PREDICATE_RE.test(name)) return false
      }
      break
    }
    case "function_call_expression": {
      const fn = node.childForFieldName("function")?.text ?? ""
      if (WRITE_FUNCTIONS.has(fn)) return false
      break
    }
    case "object_creation_expression":
      // new Service($request->x) — the constructor (or what follows) may act on the input
      if (requestDerived(node.text, requestVars)) return false
      break
    case "assignment_expression": {
      // $model->field = … (property write on an object, e.g. before ->save())
      const left = node.childForFieldName("left")
      if (left?.type === "member_access_expression") return false
      break
    }
  }
  for (const child of node.children as Parser.SyntaxNode[]) {
    if (!bodyIsPure(child, requestVars)) return false
  }
  return true
}

// ---- Lookups keyed by an unguessable secret -------------------------------

const SECRET_COLUMN_RE = /^(hash|token|secret|[\w]+_(hash|token|secret))$/i

/**
 * `PaymentHash::where('hash', $request->input('payment_hash'))`, `->whereToken($request->token)`:
 * the caller must already hold the secret, which is the authorization. Returns the column.
 */
export function secretLookupColumn(node: Parser.SyntaxNode): string | null {
  if (node.type !== "member_call_expression" && node.type !== "scoped_call_expression") return null
  const name = node.childForFieldName("name")?.text ?? ""
  const args = callArgs(node)
  let col = ""
  if (name === "where" || name === "firstWhere") col = args.match(/^\(\s*['"]([\w.]+)['"]\s*,/)?.[1]?.split(".").pop() ?? ""
  else if (/^where[A-Z]\w*$/.test(name)) col = name.slice(5).replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()
  if (!col || !SECRET_COLUMN_RE.test(col)) return null
  // The value must come from the request, not a constant.
  return REQUEST_RE.test(args) || /\$\w+/.test(args.replace(/^\(\s*['"][\w.]+['"]\s*,/, "")) ? col : null
}
