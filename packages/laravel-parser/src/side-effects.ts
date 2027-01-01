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
 *   data other than a known read-only one (`checkDomainAvailable(request()->input(…))`).
 *   Such a handler can only answer from the caller's own context, config or constants.
 */
import type Parser from "tree-sitter"
import { findMethod } from "./php-source.js"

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
function hasForeignWrite(node: Parser.SyntaxNode, vars: CallerVars): boolean {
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

interface SelfCall {
  /** Method name; null when it is dynamic (`$this->$action()`). */
  name: string | null
  /** `parent::x()`: the target is never in this class. */
  inherited: boolean
  args: Parser.SyntaxNode[]
}

/** `$this->x()`, `self::x()`, `static::x()` and `parent::x()` calls of a body. */
function selfCalls(body: Parser.SyntaxNode): SelfCall[] {
  const calls: SelfCall[] = []
  const walk = (node: Parser.SyntaxNode): void => {
    if (CALL_NODES.has(node.type)) {
      const target = (node.childForFieldName("object") ?? node.childForFieldName("scope"))?.text ?? ""
      if (/^(\$this|self|static|parent)$/.test(target)) {
        const name = node.childForFieldName("name")
        const args = (node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[]
        calls.push({
          name:      name?.type === "name" ? name.text : null,
          inherited: target === "parent",
          args:      args.filter((a) => a.type === "argument"),
        })
      }
    }
    for (const child of node.children as Parser.SyntaxNode[]) walk(child)
  }
  walk(body)
  return calls
}

/** Parameters of `helper` whose argument satisfies `test` at every one of `calls`. */
function paramsReceiving(
  helper: Parser.SyntaxNode,
  calls: SelfCall[],
  test: (value: Parser.SyntaxNode) => boolean,
): string[] {
  return paramNames(helper).filter((_, i) =>
    calls.every(({ args }) => {
      const arg = args[i]
      // A named argument (`user: $x`) does not follow the parameter order.
      if (!arg || arg.childForFieldName("name")) return false
      const value = arg.firstNamedChild
      return !!value && test(value)
    }),
  )
}

function paramNames(method: Parser.SyntaxNode): string[] {
  return ((method.childForFieldName("parameters")?.namedChildren ?? []) as Parser.SyntaxNode[])
    .map((p) => p.childForFieldName("name")?.text)
    .filter((p): p is string => p !== undefined)
}

/**
 * Writes of a handler and of every same-class helper it reaches, at any depth:
 * - `foreign`: some record written is not provably the caller's;
 * - `outsideSecret`: some record written is neither the caller's nor reached from a
 *   record found by its secret (see secretLookupColumn).
 * Methods inherited from a trait or parent class are not in the file and not seen.
 */
export function analyzeWrites(root: Parser.SyntaxNode, method: Parser.SyntaxNode): { foreign: boolean; outsideSecret: boolean } {
  const result = { foreign: false, outsideSecret: false }
  const visited = new Set<string>()

  const visit = (m: Parser.SyntaxNode, callerParams: string[], secretParams: string[]): void => {
    const key = [m.startIndex, ...callerParams, "|", ...secretParams].join(" ")
    const body = m.childForFieldName("body")
    if (!body || visited.has(key)) return
    visited.add(key)

    const callerVars = collectCallerVars(body, callerParams)
    const secret = collectSecretVars(m, secretParams)
    if (hasForeignWrite(body, callerVars)) result.foreign = true
    if (hasWriteOutsideSecret(body, callerVars, secret)) result.outsideSecret = true

    const byName = new Map<string, SelfCall[]>()
    for (const call of selfCalls(body)) {
      if (call.name && !call.inherited) byName.set(call.name, [...(byName.get(call.name) ?? []), call])
    }
    for (const [name, calls] of byName) {
      const helper = findMethod(root, name)
      if (!helper) continue
      visit(
        helper,
        paramsReceiving(helper, calls, (v) => exprOrigin(v, callerVars) === "caller"),
        paramsReceiving(helper, calls, (v) => fromSecret(v, secret)),
      )
    }
  }
  visit(method, [], [])
  return result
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

// Global functions that change state, whatever they are given.
const WRITE_FUNCTIONS = new Set([
  "dispatch", "dispatch_sync", "event", "broadcast", "cache", "session", "info", "logger",
  "file_put_contents", "fwrite", "fputs", "unlink", "rename", "copy", "mkdir", "rmdir", "touch",
  "mail", "exec", "shell_exec", "system", "passthru", "proc_open", "popen", "curl_exec",
  "dispatch_now", "retry", "call_user_func", "call_user_func_array",
])

// The only global functions that may be fed with request data. Anything else —
// a project helper such as cancel_order($request->id) — may act on it.
const READ_FUNCTIONS = new Set([
  "trim", "ltrim", "rtrim", "strtolower", "strtoupper", "ucfirst", "lcfirst", "ucwords", "strlen", "substr",
  "strpos", "stripos", "strrpos", "strcmp", "strcasecmp", "str_replace", "str_contains", "str_starts_with",
  "str_ends_with", "str_pad", "str_split", "sprintf", "number_format", "nl2br", "htmlspecialchars", "strip_tags",
  "explode", "implode", "join", "preg_match", "preg_match_all", "preg_replace", "preg_split", "preg_quote",
  "mb_strtolower", "mb_strtoupper", "mb_strlen", "mb_substr", "ctype_digit", "ctype_alpha", "ctype_alnum",
  "count", "in_array", "range", "min", "max", "abs", "round", "floor", "ceil", "array_merge", "array_keys",
  "array_values", "array_unique", "array_diff", "array_intersect", "array_intersect_key", "array_key_exists",
  "array_key_first", "array_slice", "array_search", "array_flip", "array_combine", "array_column", "array_fill_keys",
  "array_reverse", "array_sum", "intval", "floatval", "strval", "boolval", "is_array", "is_string", "is_numeric",
  "is_int", "is_bool", "is_null", "is_float", "json_encode", "json_decode", "base64_encode", "base64_decode",
  "urlencode", "rawurlencode", "urldecode", "http_build_query", "parse_url", "filter_var", "md5", "sha1", "hash",
  "hash_equals", "date", "strtotime", "checkdate",
  "response", "redirect", "back", "view", "abort", "abort_if", "abort_unless", "config", "route", "url",
  "ctrans", "trans", "trans_choice", "__", "collect", "optional", "data_get", "filled", "blank", "validator", "e",
])

// Reading request data off the request object.
const REQUEST_READS = new Set([
  "input", "all", "only", "except", "get", "post", "query", "has", "hasAny", "filled", "anyFilled", "isNotFilled",
  "missing", "boolean", "integer", "float", "string", "str", "date", "enum", "array", "collect", "json", "keys",
  "validate", "validated", "safe", "user", "route", "routeIs", "header", "hasHeader", "bearerToken", "cookie",
  "file", "hasFile", "ip", "userAgent", "method", "isMethod", "path", "is", "url", "fullUrl", "segment",
  "ajax", "wantsJson", "expectsJson", "getContent", "getHost", "getSchemeAndHttpHost", "server", "toArray",
])

// Steps on a value built from request data that only read or shape it.
const VALUE_READS = new Set([
  "get", "first", "last", "count", "isEmpty", "isNotEmpty", "pluck", "map", "filter", "unique", "values", "keys",
  "all", "only", "except", "toArray", "toJson", "implode", "fails", "passes", "errors", "setStatusCode", "format",
])

// A call fed with request data may only be one of these: predicates that answer a
// question (checkDomainAvailable, isValid, exists…) or response builders. The prefix must
// be a whole word: cancelOrder is not can…, checkout not check…, issueRefund not is…,
// withdraw not with…. checkIn/checkOut and …AndSave/…OrCreate change state as well.
const READ_PREDICATE_RE =
  /^(?!check(In|Out)(?![a-z]))(?!\w*(And|Or)(Save|Store|Create|Update|Delete|Remove|Send|Dispatch)(?![a-z]))((check|is|has|can|exists|validate|validated|valid|contains|matches|json|view|header|with|withHeaders|noContent|response|ctrans|trans)(?![a-z])|make$|__$)/

const REQUEST_RE = /\$request\b|request\(\)|Request::|Input::|\$this->(input|validated|all)\(/

const escapeVar = (v: string): string => v.replace(/\$/g, "\\$")

const CALLER_EXPR_GLOBAL_RE = new RegExp(CALLER_EXPR_RE.source, "g")

/** The text mentions request data. `$request->user()` is the caller, not request data. */
function requestDerived(source: string, requestVars: Set<string>): boolean {
  const text = source.replace(CALLER_EXPR_GLOBAL_RE, "")
  if (REQUEST_RE.test(text)) return true
  for (const v of requestVars) {
    if (new RegExp(`${escapeVar(v)}(?![\\w])`).test(text)) return true
  }
  return false
}

/** One place where a variable gets a value. */
interface Binding {
  name: string
  /** Assigned expression, iterated expression, or object of the call a closure is passed to. */
  source: Parser.SyntaxNode | null
  /** Closure parameters: the other arguments of that call (`array_map(fn ($id) => …, $ids)`). */
  siblings: Parser.SyntaxNode[]
}

/**
 * Every binding in a body: assignments (`=`, `.=`, by reference, `$data['id'] = …`),
 * destructuring, `foreach` keys and values, and closure parameters.
 */
function collectBindings(body: Parser.SyntaxNode): Binding[] {
  const bindings: Binding[] = []
  const bind = (node: Parser.SyntaxNode, source: Parser.SyntaxNode | null, siblings: Parser.SyntaxNode[] = []): void => {
    if (node.type === "variable_name") {
      bindings.push({ name: node.text, source, siblings })
      return
    }
    for (const child of node.children as Parser.SyntaxNode[]) bind(child, source, siblings)
  }

  const walk = (node: Parser.SyntaxNode, source: Parser.SyntaxNode | null, siblings: Parser.SyntaxNode[]): void => {
    if (/^(reference_|augmented_)?assignment_expression$/.test(node.type)) {
      let left = node.childForFieldName("left")
      const right = node.childForFieldName("right")
      // $data['id'] = … : the array holds the value
      while (left?.type === "subscript_expression") left = left.namedChildren[0] as Parser.SyntaxNode | null
      // `$user = false;` before the real assignment: nothing can be reached through it
      if (left && right && /^(variable_name|list_literal)$/.test(left.type) && !/^(null|false)$/i.test(right.text)) {
        bind(left, right)
      }
    } else if (node.type === "foreach_statement") {
      const iterated = (node.namedChildren[0] as Parser.SyntaxNode | undefined) ?? null
      let bound = false
      for (const child of node.children as Parser.SyntaxNode[]) {
        if (child.type === ")") break
        if (bound) bind(child, iterated)
        if (child.type === "as") bound = true
      }
    } else if (node.type === "simple_parameter") {
      const name = node.childForFieldName("name")
      if (name) bind(name, source, siblings)
    }
    if (CALL_NODES.has(node.type) || node.type === "function_call_expression") {
      source = node.childForFieldName("object")
      siblings = ((node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
        .filter((a) => !FUNCTION_NODE_RE.test(a.firstNamedChild?.type ?? ""))
    }
    for (const child of node.children as Parser.SyntaxNode[]) walk(child, source, siblings)
  }
  walk(body, null, [])
  return bindings
}

/** Local variables holding request data or a route parameter (any method parameter). */
export function collectRequestVars(method: Parser.SyntaxNode): Set<string> {
  const vars = new Set<string>(paramNames(method))
  const body = method.childForFieldName("body")
  const bindings = body ? collectBindings(body) : []
  // Propagate until no new variable appears.
  for (let grew = true; grew; ) {
    grew = false
    for (const { name, source, siblings } of bindings) {
      if (vars.has(name)) continue
      if ([source, ...siblings].some((n) => n !== null && requestDerived(n.text, vars))) {
        vars.add(name)
        grew = true
      }
    }
  }
  return vars
}

const callArgs = (node: Parser.SyntaxNode): string => node.childForFieldName("arguments")?.text ?? ""

/**
 * True when the method and every same-class helper it reaches have no side effect and
 * hand request data only to known read-only calls. Anything unknown is not pure: a
 * wrong "pure" hides a finding. `isResponseHelper` accepts inherited methods by name.
 */
export function isPureHandler(
  root: Parser.SyntaxNode,
  method: Parser.SyntaxNode,
  isResponseHelper: (name: string) => boolean,
): boolean {
  const seen = new Set<number>()
  const pending = [method]
  for (let m = pending.pop(); m; m = pending.pop()) {
    const body = m.childForFieldName("body")
    if (!body || seen.has(m.startIndex)) continue
    seen.add(m.startIndex)
    // A helper's parameters count as request data: the caller may pass it on.
    if (!bodyIsPure(body, collectRequestVars(m))) return false
    for (const { name, inherited } of selfCalls(body)) {
      if (name === null) return false
      const helper = inherited ? null : findMethod(root, name)
      if (helper) pending.push(helper)
      else if (!isResponseHelper(name)) return false
    }
  }
  return true
}

function callIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  const nameNode = node.childForFieldName("name")
  if (nameNode?.type !== "name") return false // $model->$action()
  const name = nameNode.text
  const target = (node.childForFieldName("object") ?? node.childForFieldName("scope"))?.text ?? ""
  if (/^(\$request|request\(\))$/.test(target)) return REQUEST_READS.has(name)
  if (WRITE_METHODS.has(name)) return false
  if (READ_PREDICATE_RE.test(name)) return true
  // $order = $request->order(); $order->cancel(): the receiver carries the request data
  if (requestDerived(target, requestVars) && !VALUE_READS.has(name)) return false
  // $this->orders->purge(): a service held in a property
  if (/^\$this\??->\w+$/.test(target) && !VALUE_READS.has(name)) return false
  return !requestDerived(callArgs(node), requestVars)
}

function functionIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  const callee = node.childForFieldName("function")
  if (callee?.type !== "name" && callee?.type !== "qualified_name") return false // $fn($x)
  const fn = callee.text.replace(/^\\/, "").toLowerCase()
  if (WRITE_FUNCTIONS.has(fn)) return false
  return READ_FUNCTIONS.has(fn) || !requestDerived(callArgs(node), requestVars)
}

function bodyIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  switch (node.type) {
    case "member_call_expression":
    case "nullsafe_member_call_expression":
    case "scoped_call_expression":
      if (!callIsPure(node, requestVars)) return false
      break
    case "function_call_expression":
      if (!functionIsPure(node, requestVars)) return false
      break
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
 * The value must come from the request and be compared for equality (`!=` or `like` prove nothing).
 */
export function secretLookupColumn(node: Parser.SyntaxNode, requestVars: Set<string>): string | null {
  if (node.type !== "member_call_expression" && node.type !== "scoped_call_expression") return null
  const name = node.childForFieldName("name")?.text ?? ""
  const args = ((node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
    .filter((a) => a.type === "argument")
    .map((a) => a.text)
  let col = ""
  let value: string | undefined
  if (name === "where" || name === "firstWhere") {
    col = args[0]?.match(/^['"]([\w.]+)['"]$/)?.[1]?.split(".").pop() ?? ""
    if (args.length === 2) value = args[1]
    else if (args.length === 3 && /^['"]=['"]$/.test(args[1])) value = args[2]
  } else if (/^where[A-Z]\w*$/.test(name) && args.length === 1) {
    col = name.slice(5).replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase()
    value = args[0]
  }
  if (!SECRET_COLUMN_RE.test(col) || value === undefined) return null
  return requestDerived(value, requestVars) ? col : null
}

/** Variables holding a record found by its secret, or something reached from it. */
interface SecretVars { names: Set<string>; requestVars: Set<string> }

// Steps that widen a query beyond the constraints before them.
const WIDENING_STEP_RE = /^(or[A-Z]|union|whereNot|withoutGlobalScope)/

/**
 * The expression is the record found by the secret, or is reached from it: a chain that
 * starts at such a record (`$hash->payment->service()`), or a query pinned to one
 * (`Invoice::whereIn('id', $hash->invoice_ids)`). Merely mentioning the record is not
 * enough: `Payment::where('hash_id', $hash->id)->orWhere('id', $request->id)`.
 */
function fromSecret(node: Parser.SyntaxNode, secret: SecretVars): boolean {
  switch (node.type) {
    case "variable_name":
      return secret.names.has(node.text)
    case "parenthesized_expression":
    case "member_access_expression":
    case "nullsafe_member_access_expression":
    case "subscript_expression": {
      const inner = node.namedChildren[0] as Parser.SyntaxNode | undefined
      return !!inner && fromSecret(inner, secret)
    }
    case "assignment_expression": {
      const right = node.childForFieldName("right")
      return !!right && fromSecret(right, secret)
    }
    case "conditional_expression": {
      const branches = [node.childForFieldName("body"), node.childForFieldName("alternative")]
      return branches.every((b) => b !== null && fromSecret(b, secret))
    }
    case "binary_expression": {
      const sides = [node.childForFieldName("left"), node.childForFieldName("right")]
      return node.childForFieldName("operator")?.text === "??" && sides.every((n) => n !== null && fromSecret(n, secret))
    }
    case "object_creation_expression":
    case "function_call_expression":
      return valueFromSecret(node, secret)
  }
  if (!CALL_NODES.has(node.type)) return false

  // Walk the call chain down to its root, looking for a constraint on the secret's record.
  let pinned = false
  let root = node
  let step: Parser.SyntaxNode | null = node
  while (step && CALL_NODES.has(step.type)) {
    if (WIDENING_STEP_RE.test(step.childForFieldName("name")?.text ?? "")) return false
    if (secretLookupColumn(step, secret.requestVars) !== null || pinsToSecret(step, secret)) pinned = true
    root = step
    step = step.childForFieldName("object")
  }
  if (pinned) return true
  // Same-class helper (`$this->hydrate($hash)`) or factory (`PaymentFactory::create($hash->…)`)
  // — judged on the arguments of that first call, not on the rest of the chain.
  const isHelper  = step?.text === "$this"
  const isFactory = step === null && /^(create|make|from|build)/.test(root.childForFieldName("name")?.text ?? "")
  if (isHelper || isFactory) {
    const args = root.childForFieldName("arguments")
    return !!args && valueFromSecret(args, secret)
  }
  return step !== null && fromSecret(step, secret)
}

/** `->where('hash_id', $hash->id)`, `->whereIn('id', $hash->ids)`, `::find($hash->payment_id)`. */
function pinsToSecret(call: Parser.SyntaxNode, secret: SecretVars): boolean {
  const name = call.childForFieldName("name")?.text ?? ""
  const args = ((call.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
    .filter((a) => a.type === "argument")
  let value: Parser.SyntaxNode | undefined
  if (/^(find|findOrFail|whereKey)$/.test(name)) value = args[0]
  else if (/^(where|firstWhere|whereIn)$/.test(name)) {
    if (args.length === 2) value = args[1]
    else if (args.length === 3 && /^['"]=['"]$/.test(args[1].text)) value = args[2]
  } else if (/^where[A-Z]\w*Id$/.test(name) && args.length === 1) value = args[0]
  return value !== undefined && valueFromSecret(value, secret)
}

/** The value is computed from the secret's record and from no other request data. */
function valueFromSecret(node: Parser.SyntaxNode, secret: SecretVars): boolean {
  if (!(node.text.match(/\$\w+/g) ?? []).some((v) => secret.names.has(v))) return false
  const others = new Set([...secret.requestVars].filter((v) => !secret.names.has(v)))
  return !requestDerived(node.text, others)
}

function collectSecretVars(method: Parser.SyntaxNode, secretParams: string[]): SecretVars {
  const body = method.childForFieldName("body")
  const bindings = body ? collectBindings(body) : []

  // Start from every assigned variable and drop those with a source outside the secret's
  // record, until stable. `$payment = $payment->service()` keeps what $payment already was.
  const names = new Set([...bindings.map((b) => b.name), ...secretParams])
  for (const p of paramNames(method)) if (!secretParams.includes(p)) names.delete(p)
  const secret = { names, requestVars: collectRequestVars(method) }
  for (let changed = true; changed; ) {
    changed = false
    for (const b of bindings) {
      if (names.has(b.name) && !(b.source && fromSecret(b.source, secret))) {
        names.delete(b.name)
        changed = true
      }
    }
  }
  return secret
}

/** A write to a record that is neither the caller's nor reached from the secret's record. */
function hasWriteOutsideSecret(node: Parser.SyntaxNode, callerVars: CallerVars, secret: SecretVars): boolean {
  const name = CALL_NODES.has(node.type) ? node.childForFieldName("name")?.text ?? "" : ""
  if ((RECORD_WRITES.has(name) || WRITE_METHODS.has(name)) && isForeign(node, callerVars)) {
    const target = node.childForFieldName("object")
    const args   = node.childForFieldName("arguments")
    // PaymentFactory::create($payment_hash->…), Job::dispatch($payment): a new record or job
    // built from it. `Invoice::whereIn('id', $ids)->update([…])` writes other records.
    const buildsNew = !target && (!RECORD_WRITES.has(name) || /^(create|insert)/.test(name))
    if (!(target && fromSecret(target, secret)) && !(buildsNew && args && valueFromSecret(args, secret))) return true
  }
  return (node.children as Parser.SyntaxNode[]).some((child) => hasWriteOutsideSecret(child, callerVars, secret))
}
