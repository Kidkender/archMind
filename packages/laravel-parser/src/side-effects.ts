/**
 * Effect analysis of a controller method body, used to drop authorization
 * findings that cannot be gaps (research/laravel-scan, second triage pass):
 *
 * - Caller variables: `$user = auth()->user()` / `$contact = auth()->guard('contact')->user()`.
 *   Expressions built on them identify the caller just like `auth()->user()` itself, until
 *   the variable is assigned something else.
 * - Self-only handlers: a write to the caller's own record authorizes the route only when
 *   nothing else in the handler could touch another record or change the caller's access.
 * - Pure handlers: every call is known to be read-only (`checkDomainAvailable(…)`,
 *   `response()->json(…)`). Such a handler can only answer from the caller's own context,
 *   config or constants.
 *
 * Both work from lists of what is known to be safe. An unknown call keeps the finding: a
 * wrong "safe" hides a gap, a wrong "unsafe" only costs a look.
 */
import type Parser from "tree-sitter"
import { findMethod } from "./php-source.js"

/** An expression that yields the caller: auth()->user(), auth()->guard('x')->user(), $request->user(), Auth::id()… */
export const CALLER_EXPR_RE =
  /auth\(\)(->guard\([^)]*\))?->(user|id)\(\)|Auth::(guard\([^)]*\)->)?(user|id)\(\)|\$request->user\(\)|request\(\)->user\(\)|\$this->user\(\)/

const CALLER_ASSIGN_RE = new RegExp(`^(${CALLER_EXPR_RE.source})$`)

// A parent shared with other users (`$user->company`), and the keys that point at one.
const SHARED_PARENT_RE = /^(company|companies|account|team|teams|organi[sz]ation|tenant|workspace|vault|vaults|group|project|currentTeam)$/i
// Relations and columns that decide what the caller may do: writing them on oneself is
// privilege escalation, not self-service.
const ACCESS_RELATION_RE = /(role|permission|abilit(y|ie)|privilege)s?$/i
const ACCESS_KEY_RE = /(^|_)(role|permission|privilege|admin|owner|superuser)s?(_id)?$|^abilities$/i
// The same columns, and the keys of a shared parent (`current_team_id`), as quoted names.
const ACCESS_LITERAL_RE = /['"](\w+_)?(roles?|permissions?|privileges?|admin|owner|superuser|abilities)(_id)?['"]/i
const SHARED_KEY_WRITE_RE =
  /['"](\w+_)?(company|account|team|tenant|organi[sz]ation|workspace|group|project)_id['"]\s*(=>|\]\s*=(?![=>]))/
const SHARED_WRITE_KEY_RE = /(^|_)(company|account|team|tenant|organi[sz]ation|workspace|group|project)_id$/
// Methods that grant access whatever their argument: assignRole(), givePermissionTo(), joinTeam()…
const ACCESS_METHOD_RE = /role|permission|abilit|privilege|admin|owner|company|account|team|tenant|organi[sz]ation|workspace/i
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

// Model methods that return the model itself: $user->fill([…])->forceFill([…])->save().
const FLUENT_STEP_RE = /^(fill|forceFill|setAttribute|fresh|refresh|load|loadMissing|makeVisible|makeHidden)$/

function exprOrigin(node: Parser.SyntaxNode, vars: CallerVars): VarOrigin {
  for (let object = node.childForFieldName("object"); object; object = node.childForFieldName("object")) {
    if (!CALL_NODES.has(node.type) || !FLUENT_STEP_RE.test(node.childForFieldName("name")?.text ?? "")) break
    node = object
  }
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
  if (SHARED_PARENT_RE.test(chain.rel) || ACCESS_RELATION_RE.test(chain.rel)) return "other"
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

const TABLE_STEP_RE = /^(new[A-Z]\w*|query|replicate)$/

/** The node starts with the caller, optionally followed by ONE relation call (`rel`). */
function callerChain(node: Parser.SyntaxNode, vars: CallerVars): { matched: string; rel?: string } | null {
  let m = node.text.match(CALLER_CHAIN_RE)
  if (!m) {
    m = node.text.match(VAR_CHAIN_RE)
    if (!m || vars.origin(m.groups!.head, node.startIndex) !== "caller") return null
  }
  // $user::where(…) and $user->newQuery() start from the whole table, not from the caller
  if (/^\s*::/.test(node.text.slice(m[0].length)) || TABLE_STEP_RE.test(m.groups?.rel ?? "")) return null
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
 * The filter compares the column with the caller and nothing else, and no later step
 * widens the query (`orWhere`, `union`…). `where('user_id', $request->input('u', auth()->id()))`
 * mentions the caller, but the request picks the user.
 */
export function narrowsToCaller(call: Parser.SyntaxNode, vars: CallerVars): boolean {
  const args = ((call.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
    .filter((a) => a.type === "argument")
  if (args.some((a) => a.childForFieldName("name"))) return false // named arguments: order unknown
  let value = args[0]
  if (call.childForFieldName("name")?.text === "where") {
    if (args.length < 2 || args.length > 3) return false // a fourth argument may be 'or'
    if (args.length === 3 && !/^['"]=['"]$/.test(args[1].text)) return false
    value = args[args.length - 1]
  } else if (args.length !== 1) return false
  if (!value || !isCallerValue(value, callerKeyColumn(call, vars) ?? "", vars)) return false
  // Down to the start of the chain, then up to its end.
  for (let n: Parser.SyntaxNode | null = call; n && CALL_NODES.has(n.type); n = n.childForFieldName("object")) {
    if (WIDENING_STEP_RE.test(n.childForFieldName("name")?.text ?? "")) return false
  }
  let step = call
  for (let p = call.parent; p && CALL_NODES.has(p.type); p = p.parent) {
    const object = p.childForFieldName("object")
    if (object?.startIndex !== step.startIndex || object.endIndex !== step.endIndex) break
    if (WIDENING_STEP_RE.test(p.childForFieldName("name")?.text ?? "")) return false
    step = p
  }
  return true
}

const CALLER_VALUE_RE = new RegExp(
  `^(?:\\((?:int|string)\\))?(?:${CALLER_EXPR_RE.source}|(?<head>\\$\\w+))(?:\\??->(?:(?<prop>\\w+)|(?:getKey|getAuthIdentifier)\\(\\)))?$`,
)

/**
 * The whole expression is the caller's own key (`auth()->id()`, `$user->id`) or its value
 * of the same column (`client_id` for `whereClientId`). `$user->manager_id` and
 * `$user->company->owner_id` are ids of other users.
 */
function isCallerValue(node: Parser.SyntaxNode, column: string, vars: CallerVars): boolean {
  const m = node.text.replace(/\s+/g, "").match(CALLER_VALUE_RE)
  if (!m) return false
  if (m.groups?.prop && m.groups.prop !== "id" && m.groups.prop !== column) return false
  return !m.groups?.head || vars.origin(m.groups.head, node.startIndex) === "caller"
}

const WIDENING_STEP_RE = /^(or[A-Z]|union|whereNot|withoutGlobalScope)/

/**
 * A write through the caller's own record or relation (`auth()->user()->update()`,
 * `$user->tokens()->delete()`) → its label. Null through a shared parent
 * (`$user->company->update()`), which still needs a role check.
 */
export function callerWrite(call: Parser.SyntaxNode, vars: CallerVars): string | null {
  const chain = callerChain(call, vars)
  if (!chain || SHARED_PARENT_RE.test(chain.rel ?? "") || ACCESS_RELATION_RE.test(chain.rel ?? "")) return null
  // `$user->company->update()` reaches a shared parent through a property, not a call
  const nextProp = call.text.slice(chain.matched.length).match(/^\s*\??->\s*(\w+)\b(?!\s*\()/)?.[1] ?? ""
  if (SHARED_PARENT_RE.test(nextProp) || ACCESS_RELATION_RE.test(nextProp)) return null
  const name = call.childForFieldName("name")?.text ?? ""
  return chain.rel ? `${chain.rel}()->${name}` : name
}

// ---- Effects outside the caller's own records -----------------------------

const CALL_NODES = new Set(["member_call_expression", "nullsafe_member_call_expression", "scoped_call_expression"])

const RECORD_WRITES = new Set([
  "save", "saveQuietly", "saveOrFail", "update", "updateQuietly", "updateOrCreate", "updateOrInsert",
  "delete", "deleteQuietly", "forceDelete", "restore", "destroy", "fill", "forceFill", "touch",
  "create", "createQuietly", "createMany", "firstOrCreate", "insert", "insertGetId", "insertOrIgnore", "upsert",
  "increment", "decrement", "attach", "detach", "sync", "syncWithoutDetaching", "toggle",
])

// Stores that hold no model records: clearing the caller's session or old avatar.
const NON_RECORD_STORE_RE = /^((Cache|Session|Cookie|Storage|File|Redis)::|(session|cache|cookie)\(|\$request->session\()/
const OWN_SESSION_RE = /^(Auth::|auth\()/

/** What is known about the local variables of one method body. */
interface Scope { vars: CallerVars; requestVars: Set<string>; body: Parser.SyntaxNode }

/** Every call of the chain `call` is part of, from its end down to its start. */
function wholeChain(call: Parser.SyntaxNode): Parser.SyntaxNode[] {
  let top = call
  for (let p = top.parent; p && CALL_NODES.has(p.type); p = p.parent) {
    const object = p.childForFieldName("object")
    if (object?.startIndex !== top.startIndex || object.endIndex !== top.endIndex) break
    top = p
  }
  const calls: Parser.SyntaxNode[] = []
  for (let n: Parser.SyntaxNode | null = top; n; n = n.childForFieldName("object")) {
    if (CALL_NODES.has(n.type)) calls.push(n)
  }
  return calls
}

/** Names of the relations and properties `call` goes through before its own name. */
function hops(call: Parser.SyntaxNode): string[] {
  const names: string[] = []
  for (let n = call.childForFieldName("object"); n; n = n.childForFieldName("object")) {
    const name = n.childForFieldName("name")
    if (name) names.push(name.text)
  }
  return names
}

/**
 * True when the body does something that is not provably limited to the caller's own
 * records. Writing the caller's row authorizes that write only: invoiceninja's SMS
 * `confirm` saves `$user` but also the account shared by the whole company.
 */
function hasForeignEffect(node: Parser.SyntaxNode, scope: Scope): boolean {
  if (CALL_NODES.has(node.type) && isForeignCall(node, scope)) return true
  if (node.type === "function_call_expression" && !functionIsPure(node, scope.requestVars)) {
    const own = /^(session|cache|cookie)$/.test(node.childForFieldName("function")?.text ?? "")
    if (!own || requestDerived(callArgs(node), scope.requestVars)) return true
  }
  if (node.type === "object_creation_expression" && !creationIsPure(node, scope.requestVars)) return true
  if (UNKNOWN_EFFECT_NODES.has(node.type)) return true
  if (writesRequestKey(node, scope)) return true
  const property = writtenProperty(node)
  if (property && !isOwnProperty(property, scope.vars)) return true
  return (node.children as Parser.SyntaxNode[]).some((child) => hasForeignEffect(child, scope))
}

function isForeignCall(call: Parser.SyntaxNode, scope: Scope): boolean {
  const { vars, requestVars } = scope
  const nameNode = call.childForFieldName("name")
  if (nameNode?.type !== "name") return true // $model->$action()
  if (isSelfCall(call)) return false         // its body is checked on its own
  if (callIsPure(call, requestVars)) return false

  const name = nameNode.text
  const args = callArgs(call)
  const base = chainBase(call)
  const own = callerChain(call, vars) !== null
    || (base.type === "variable_name" && vars.origin(base.text, base.startIndex) === "owned")
  // X::where('user_id', auth()->id())->update(…): only the caller's rows
  const scoped = wholeChain(call).some((step) => callerKeyColumn(step, vars) && narrowsToCaller(step, vars))
  if (own || scoped) {
    if (hops(call).some((h) => SHARED_PARENT_RE.test(h) || ACCESS_RELATION_RE.test(h) || (own && TABLE_STEP_RE.test(h)))) return true
    if (MASS_WRITE_RE.test(name) && writesUnknownColumns(call, scope)) return true
    if (RECORD_WRITES.has(name) || VALUE_READS.has(name) || QUERY_READ_RE.test(name)) return false
    // $user->posts(), $user->markEmailAsVerified(); but not $user->assignRole(…) or $user->approve($order)
    return ACCESS_METHOD_RE.test(name) || requestDerived(args, requestVars)
  }
  if (OWN_SESSION_RE.test(call.text) && /^(logout|logoutOtherDevices|logoutCurrentDevice)$/.test(name)) return false
  return !NON_RECORD_STORE_RE.test(call.text) || requestDerived(args, requestVars)
}

const MASS_WRITE_RE = /^(update|updateQuietly|updateOrFail|fill|forceFill)$/

/**
 * `$user->update($request->all())`: the request picks the columns written on the caller,
 * `role` included. Accepted: literal arrays, `only(…)` with literal names, validated data,
 * and variables or merges made of these. What a helper returns is unknown.
 */
function writesUnknownColumns(call: Parser.SyntaxNode, { vars, requestVars, body }: Scope): boolean {
  const target = call.childForFieldName("object")
  if (!target || exprOrigin(target, vars) !== "caller") return false
  const args = ((call.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
  return args.some((a) => !a.firstNamedChild || !hasKnownColumns(a.firstNamedChild, requestVars, body, new Set()))
}

function hasKnownColumns(node: Parser.SyntaxNode, requestVars: Set<string>, body: Parser.SyntaxNode, seen: Set<string>): boolean {
  const known = (n: Parser.SyntaxNode | null | undefined): boolean => !!n && hasKnownColumns(n, requestVars, body, seen)

  if (node.type === "array_creation_expression") {
    return (node.namedChildren as Parser.SyntaxNode[]).every((item) => {
      if (item.type !== "array_element_initializer") return item.type === "comment"
      const [key, value] = item.namedChildren as Parser.SyntaxNode[]
      if (key?.type === "variadic_unpacking") return known(key.firstNamedChild) // ...$request->all()
      return value === undefined || !requestDerived(key.text, requestVars)
    })
  }
  if (CALL_NODES.has(node.type)) {
    const name = node.childForFieldName("name")?.text ?? ""
    if (/^(validated|validate)$/.test(name)) return true
    if (name === "only" && LITERAL_NAMES_RE.test(callArgs(node))) return true
  }
  if (node.type === "function_call_expression" && /^\\?array_(merge|filter)$/.test(node.childForFieldName("function")?.text ?? "")) {
    const args = (node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[]
    return args.every((a) => FUNCTION_NODE_RE.test(a.firstNamedChild?.type ?? "") || known(a.firstNamedChild))
  }
  // $this->payload() may return $request->all()
  if (node.type !== "variable_name") return !requestDerived(node.text, requestVars) && !hasSelfCall(node)

  // $data: every value it gets must have known columns, and there must be one
  if (seen.has(node.text)) return true
  seen.add(node.text)
  let assigned = false
  const walk = (n: Parser.SyntaxNode): boolean => {
    if (/^(reference_|augmented_)?assignment_expression$/.test(n.type)) {
      const left = n.childForFieldName("left")
      if (left?.text === node.text) {
        assigned = true
        if (!known(n.childForFieldName("right"))) return false
      } else if (left?.type === "subscript_expression" && left.text.startsWith(`${node.text}[`)) {
        // $data['name'] = … names its column; $data[$request->key] does not
        assigned = true
        if (requestDerived(left.text.slice(node.text.length), requestVars)) return false
      } else if (left?.type === "list_literal" && left.text.includes(node.text)) return false
    } else if (n.type === "foreach_statement" && n.namedChildren.slice(1, -1).some((c) => c.text.includes(node.text))) {
      if (hasSelfCall(n.namedChildren[0] as Parser.SyntaxNode)) return false
    }
    return (n.children as Parser.SyntaxNode[]).every(walk)
  }
  return walk(body) && (assigned || !requestDerived(node.text, requestVars))
}

// Column names written in the code: only('name', 'email'), only(['name']).
const LITERAL_NAMES_RE = /^\((?:[\s[\],]|'[\w.-]+'|"[\w.-]+")*\)$/

const hasSelfCall = (node: Parser.SyntaxNode): boolean =>
  (CALL_NODES.has(node.type) && isSelfCall(node)) || (node.children as Parser.SyntaxNode[]).some(hasSelfCall)

/** First expression of a call chain: `$post` in `$post->comments()->delete()`. */
function chainBase(call: Parser.SyntaxNode): Parser.SyntaxNode {
  let base = call
  for (let n = base.childForFieldName("object"); n; n = n.childForFieldName("object")) base = n
  return base
}

/** `$user[$request->input('k')] = …`: the request picks the column written on a record. */
function writesRequestKey(node: Parser.SyntaxNode, { vars, requestVars }: Scope): boolean {
  if (!/^(reference_|augmented_)?assignment_expression$/.test(node.type)) return false
  const left = node.childForFieldName("left")
  const record = left?.type === "subscript_expression" ? left.namedChildren[0] as Parser.SyntaxNode : null
  return record?.type === "variable_name"
    && vars.origin(record.text, record.startIndex) !== "other"
    && requestDerived(left!.text.slice(record.text.length), requestVars)
}

/** `$user->name = …` on the caller or an owned record, or a property of the controller. */
function isOwnProperty(property: Parser.SyntaxNode, vars: CallerVars): boolean {
  if (property.type !== "member_access_expression") return false
  const target = property.childForFieldName("object")
  const name = property.childForFieldName("name")
  if (!target || name?.type !== "name") return false
  if (target.text === "$this") return true
  if (ACCESS_KEY_RE.test(name.text) || SHARED_WRITE_KEY_RE.test(name.text)) return false
  return exprOrigin(target, vars) !== "other"
}

/** The body names a column that decides what the caller may access (`'role' => …`). */
function writesAccessColumn(body: Parser.SyntaxNode, vars: CallerVars): boolean {
  if (ACCESS_LITERAL_RE.test(body.text) || SHARED_KEY_WRITE_RE.test(body.text)) return true
  // $user->update($request->only('company_id'))
  const walk = (node: Parser.SyntaxNode): boolean =>
    (CALL_NODES.has(node.type)
      && RECORD_WRITES.has(node.childForFieldName("name")?.text ?? "")
      && callerChain(node, vars) !== null
      && (callArgs(node).match(/['"]\w+['"]/g) ?? []).some((l) => SHARED_WRITE_KEY_RE.test(l.slice(1, -1))))
    || (node.children as Parser.SyntaxNode[]).some(walk)
  return walk(body)
}

interface SelfCall {
  /** Method name; null when it is dynamic (`$this->$action()`). */
  name: string | null
  /** `parent::x()`: the target is never in this class. */
  inherited: boolean
  args: Parser.SyntaxNode[]
}

const SELF_TARGET_RE = /^(\$this|self|static|parent)$/

const callTarget = (call: Parser.SyntaxNode): string =>
  (call.childForFieldName("object") ?? call.childForFieldName("scope"))?.text ?? ""

const isSelfCall = (call: Parser.SyntaxNode): boolean => SELF_TARGET_RE.test(callTarget(call))

/** `$this->x()`, `self::x()`, `static::x()` and `parent::x()` calls of a body. */
function selfCalls(body: Parser.SyntaxNode): SelfCall[] {
  const calls: SelfCall[] = []
  const walk = (node: Parser.SyntaxNode): void => {
    if (CALL_NODES.has(node.type)) {
      const target = callTarget(node)
      if (SELF_TARGET_RE.test(target)) {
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
 * True when the handler, or a same-class helper it reaches at any depth, may touch a
 * record that is not provably the caller's, or change what the caller has access to.
 * Inherited methods (trait, parent class) are not in the file: only those that
 * `isResponseHelper` knows by name are trusted.
 */
export function reachesBeyondCaller(
  root: Parser.SyntaxNode,
  method: Parser.SyntaxNode,
  isResponseHelper: (name: string) => boolean,
): boolean {
  const visited = new Set<string>()

  const visit = (m: Parser.SyntaxNode, callerParams: string[]): boolean => {
    const key = [m.startIndex, ...callerParams].join(" ")
    const body = m.childForFieldName("body")
    if (!body || visited.has(key)) return false
    visited.add(key)

    const vars = collectCallerVars(body, callerParams)
    if (writesAccessColumn(body, vars)) return true
    if (hasForeignEffect(body, { vars, requestVars: collectRequestVars(m, callerParams), body })) return true

    const byName = new Map<string, SelfCall[]>()
    for (const call of selfCalls(body)) {
      if (!call.name) return true
      if (call.inherited || !findMethod(root, call.name)) {
        if (!isResponseHelper(call.name)) return true
        continue
      }
      byName.set(call.name, [...(byName.get(call.name) ?? []), call])
    }
    return [...byName].some(([name, calls]) => {
      const helper = findMethod(root, name)!
      return visit(helper, paramsReceiving(helper, calls, (v) => exprOrigin(v, vars) === "caller"))
    })
  }
  return visit(method, [])
}

// ---- Known-safe calls -----------------------------------------------------

// Calls safe by name, even with request data: predicates that answer a question
// (checkDomainAvailable, isValid, exists…) or response builders. The prefix must
// be a whole word: cancelOrder is not can…, checkout not check…, issueRefund not is…,
// withdraw not with…. checkIn/checkOut change state as well,
// and so may the second half of validateAndCharge or checkOrCreate.
const READ_PREDICATE_RE =
  /^(?!check(In|Out)(?![a-z]))(?!\w*(And|Or)(?!(Fail|New|Null)(?![a-z]))[A-Z])((check|is|has|can|exists|validate|validated|valid|contains|matches|json|view|header|with|withHeaders|noContent|response|ctrans|trans)(?![a-z])|__$)/

// Steps that only read, and are safe as long as no request data picks the record:
// Order::find($request->id) may return anyone's order.
const QUERY_READ_RE =
  /^(?!\w*(And|Or)(?!(Fail|New|Null)(?![a-z]))[A-Z])((where|find|first|with|without|orderBy|get|only|select|group|load)(?![a-z])\w*|user|id|guard|query|sole|latest|oldest|limit|take|skip|paginate|simplePaginate|value|sum|min|max|avg|fresh|refresh|toString|lookup|now|today|parse|\w+To(Array|String))$/

// Steps on a value that only read or shape it.
const VALUE_READS = new Set([
  "get", "first", "last", "count", "isEmpty", "isNotEmpty", "pluck", "map", "filter", "unique", "values", "keys",
  "all", "only", "except", "toArray", "toJson", "implode", "fails", "passes", "errors", "setStatusCode", "format",
])

// Reading request data off the request object.
const REQUEST_READS = new Set([
  "input", "all", "only", "except", "get", "post", "query", "has", "hasAny", "filled", "anyFilled", "isNotFilled",
  "missing", "boolean", "integer", "float", "string", "str", "date", "enum", "array", "collect", "json", "keys",
  "validate", "validated", "safe", "user", "route", "routeIs", "header", "hasHeader", "bearerToken", "cookie",
  "file", "hasFile", "ip", "userAgent", "method", "isMethod", "path", "is", "url", "fullUrl", "segment",
  "ajax", "wantsJson", "expectsJson", "getContent", "getHost", "getSchemeAndHttpHost", "server", "toArray",
  "session", "merge",
])

// Global functions that only compute or build a response. A project helper such as
// cancel_order($id) is not listed and may do anything.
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
  "hash_equals", "date", "time", "microtime", "strtotime", "checkdate", "now", "today", "bcrypt", "random_int", "rand",
  "response", "redirect", "back", "view", "abort", "abort_if", "abort_unless", "config", "route", "url",
  "ctrans", "trans", "trans_choice", "__", "collect", "optional", "data_get", "filled", "blank", "validator", "e",
  "request", "auth", "app", "info", "logger", "nlog", "report", "class_basename", "get_class", "method_exists",
])

// X::make() that only builds a value. OrderFactory::make($request->all()) may do anything.
const VALUE_MAKER_RE = /^\\?(\w+\\)*(Validator|Hash|Collection|Response|View|Carbon|\w+(Resource|Collection))$|^app\(\)$/

// Facades that act outside the application even through a read-looking name (Http::get).
const ACTING_FACADE_RE = /^\\?(Http|Process|Artisan|Mail|Notification|Bus|Queue|Event|Broadcast)::/
// Building a response touches no record, whatever the step: redirect()->route('x')->with(…).
const RESPONSE_CHAIN_RE = /^(response|redirect|back|view)\(/
// Steps that read a file: one chosen by the request is not safe.
const FILE_RESPONSE_RE = /^(download|file)$/
const LOG_RE = /^(\\?Log::|logger\(\)->)/

// Value objects and responses. Any other constructor may act, or hand its input to what follows.
const VALUE_CLASS_RE = /(^|\\)(\w*(Exception|Response|Resource|Collection)|stdClass|DateTime(Immutable)?|Carbon)$/

const UNKNOWN_EFFECT_NODES = new Set([
  "include_expression", "include_once_expression", "require_expression", "require_once_expression",
  "shell_command_expression",
])

const REQUEST_RE =
  /\$request\b|\brequest\(|Request::|Input::|\bRoute::|\$_(GET|POST|REQUEST|COOKIE|FILES|SERVER)\b|\$this->(request\b|(input|validated|all|route)\()/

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
  /** Closure parameters: the other arguments of that call (`array_map(fn ($id) => …, $ids)`). Array items: the keys. */
  siblings: Parser.SyntaxNode[]
  /** Parameter of a closure kept for later (`$fn = function ($id) …`): it may get anything. */
  unknown: boolean
}

// Functions that fill their third argument from the others: preg_match($re, $subject, $matches).
const FILLS_THIRD_ARG_RE = /^\\?preg_match(_all)?$/i

/**
 * Every binding in a body: assignments (`=`, `.=`, by reference, `$data['id'] = …`),
 * destructuring, `foreach` keys and values, closure parameters and `preg_match` results.
 */
function collectBindings(body: Parser.SyntaxNode): Binding[] {
  const bindings: Binding[] = []
  const bind = (node: Parser.SyntaxNode, source: Parser.SyntaxNode | null, siblings: Parser.SyntaxNode[] = [], unknown = false): void => {
    if (node.type === "variable_name") {
      bindings.push({ name: node.text, source, siblings, unknown })
      return
    }
    for (const child of node.children as Parser.SyntaxNode[]) bind(child, source, siblings, unknown)
  }

  const walk = (node: Parser.SyntaxNode, source: Parser.SyntaxNode | null, siblings: Parser.SyntaxNode[], stored: boolean): void => {
    if (FUNCTION_NODE_RE.test(node.type)) stored = node.parent?.type !== "argument"
    if (/^(reference_|augmented_)?assignment_expression$/.test(node.type)) {
      let left = node.childForFieldName("left")
      const right = node.childForFieldName("right")
      // $data['id'] = … : the array holds the value, and the key
      const keys: Parser.SyntaxNode[] = []
      while (left?.type === "subscript_expression") {
        keys.push(...(left.namedChildren.slice(1) as Parser.SyntaxNode[]))
        left = left.namedChildren[0] as Parser.SyntaxNode | null
      }
      // `$user = false;` before the real assignment: nothing can be reached through it
      if (left && right && /^(variable_name|list_literal)$/.test(left.type) && !/^(null|false)$/i.test(right.text)) {
        bind(left, right, keys)
      }
    } else if (node.type === "foreach_statement") {
      const iterated = (node.namedChildren[0] as Parser.SyntaxNode | undefined) ?? null
      let bound = false
      for (const child of node.children as Parser.SyntaxNode[]) {
        if (child.type === ")") break
        if (bound) bind(child, iterated)
        if (child.type === "as") bound = true
      }
    } else if (node.type === "simple_parameter" || node.type === "variadic_parameter") {
      const name = node.childForFieldName("name")
      if (name) bind(name, source, siblings, stored)
    }
    if (CALL_NODES.has(node.type) || node.type === "function_call_expression") {
      source = node.childForFieldName("object")
      siblings = ((node.childForFieldName("arguments")?.namedChildren ?? []) as Parser.SyntaxNode[])
        .filter((a) => !FUNCTION_NODE_RE.test(a.firstNamedChild?.type ?? ""))
      if (siblings[2] && FILLS_THIRD_ARG_RE.test(node.childForFieldName("function")?.text ?? "")) {
        bind(siblings[2], null, siblings.slice(0, 2))
      }
    }
    for (const child of node.children as Parser.SyntaxNode[]) walk(child, source, siblings, stored)
  }
  walk(body, null, [], false)
  return bindings
}

/**
 * Local variables holding request data or a route parameter: any method parameter,
 * except the ones in `callerParams`, known to receive the caller.
 */
function collectRequestVars(method: Parser.SyntaxNode, callerParams: string[] = []): Set<string> {
  const vars = new Set<string>(paramNames(method).filter((p) => !callerParams.includes(p)))
  const body = method.childForFieldName("body")
  const bindings = body ? collectBindings(body) : []
  // Propagate until no new variable appears.
  for (let grew = true; grew; ) {
    grew = false
    for (const { name, source, siblings, unknown } of bindings) {
      if (vars.has(name)) continue
      if (unknown || [source, ...siblings].some((n) => n !== null && requestDerived(n.text, vars))) {
        vars.add(name)
        grew = true
      }
    }
  }
  return vars
}

// ---- Pure handler -------------------------------------------------------

const callArgs = (node: Parser.SyntaxNode): string => node.childForFieldName("arguments")?.text ?? ""

/**
 * True when the method and every same-class helper it reaches make only known read-only
 * calls. Anything unknown is not pure: a wrong "pure" hides a finding. `isResponseHelper` accepts inherited methods by name.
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
  const target = callTarget(node)
  if (LOG_RE.test(node.text)) return true
  if (ACTING_FACADE_RE.test(node.text)) return false
  if (/^(\$request|\$this->request|request\(\))$/.test(target)) return REQUEST_READS.has(name)
  if (RESPONSE_CHAIN_RE.test(node.text)) return !FILE_RESPONSE_RE.test(name) || !requestDerived(callArgs(node), requestVars)
  if (READ_PREDICATE_RE.test(name) || (name === "make" && VALUE_MAKER_RE.test(target))) return true
  if (requestDerived(callArgs(node), requestVars)) return false
  // $items->map('cancel_order'): a callable given by name
  if (/^(map|filter)$/.test(name) && /^\(\s*['"[]/.test(callArgs(node))) return false
  if (VALUE_READS.has(name)) return true
  // $order = $request->order(); $order->getX(): the receiver carries the request data.
  // $this->orders->getX(): a service held in a property.
  if (requestDerived(target, requestVars) || /^\$this\??->\w+$/.test(target)) return false
  return QUERY_READ_RE.test(name) || SHARED_PARENT_RE.test(name)
}

function functionIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  const callee = node.childForFieldName("function")
  if (callee?.type !== "name" && callee?.type !== "qualified_name") return false // $fn($x)
  const fn = callee.text.replace(/^\\/, "").toLowerCase()
  // array_filter($ids, 'cancel_order'): a callable given by name
  if (fn === "array_filter") {
    const callback = (node.childForFieldName("arguments")?.namedChildren ?? [])[1] as Parser.SyntaxNode | undefined
    return !callback || FUNCTION_NODE_RE.test(callback.firstNamedChild?.type ?? "")
  }
  // file_get_contents(config('version_url')) only reads, unless the request picks the file
  return READ_FUNCTIONS.has(fn) || (fn === "file_get_contents" && !requestDerived(callArgs(node), requestVars))
}

function creationIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  const cls = (node.namedChildren as Parser.SyntaxNode[]).find((c) => c.type === "name" || c.type === "qualified_name")
  if (!cls) return false
  // $request->validate(['steps' => [new Steps()]]): a validation rule
  if (!requestDerived(node.text, requestVars) && isValidationRule(node)) return true
  if (!VALUE_CLASS_RE.test(cls.text)) return false
  return /Exception$/.test(cls.text) || !requestDerived(node.text, requestVars)
}

function isValidationRule(node: Parser.SyntaxNode): boolean {
  for (let p = node.parent; p && !FUNCTION_NODE_RE.test(p.type); p = p.parent) {
    if (!CALL_NODES.has(p.type)) continue
    const name = p.childForFieldName("name")?.text ?? ""
    return /^validate(WithBag)?$/.test(name) || (name === "make" && callTarget(p) === "Validator")
  }
  return false
}

/** Property or static member changed by an assignment, `+=`, `++` or `unset()`; null for local variables. */
function writtenProperty(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let left: Parser.SyntaxNode | null = null
  if (/^(reference_|augmented_)?assignment_expression$/.test(node.type)) left = node.childForFieldName("left")
  else if (node.type === "update_expression" || node.type === "unset_statement") {
    left = (node.namedChildren[0] as Parser.SyntaxNode | undefined) ?? null
  }
  while (left?.type === "subscript_expression") left = (left.namedChildren[0] as Parser.SyntaxNode | undefined) ?? null
  if (!left || left.type === "variable_name") return null
  if (left.type === "list_literal" && !/->|::/.test(left.text)) return null
  return left
}

function bodyIsPure(node: Parser.SyntaxNode, requestVars: Set<string>): boolean {
  if (CALL_NODES.has(node.type)) {
    // $this->helper(): isPureHandler checks its body, with every parameter as request data
    if (!isSelfCall(node) && !callIsPure(node, requestVars)) return false
  } else if (node.type === "function_call_expression") {
    if (!functionIsPure(node, requestVars)) return false
  } else if (node.type === "object_creation_expression") {
    if (!creationIsPure(node, requestVars)) return false
  } else if (UNKNOWN_EFFECT_NODES.has(node.type) || writtenProperty(node)) {
    return false
  }
  return (node.children as Parser.SyntaxNode[]).every((child) => bodyIsPure(child, requestVars))
}
