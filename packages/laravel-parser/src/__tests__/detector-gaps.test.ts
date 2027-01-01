/**
 * Second triage pass of research/laravel-scan (invoiceninja): 13 of the last 21
 * HIGH findings were false positives from four gaps. Each gap has cases that must
 * be dropped and look-alike cases that must still be reported.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs"
import { tmpdir } from "os"
import { join, dirname } from "path"
import { augmentGraph } from "../graph-augmenter.js"
import type { IntermediateExecutionGraph } from "@kidkender/archmind-protocol"

let root: string

function put(rel: string, body: string): void {
  const p = join(root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, body)
}

function graphFor(controller: string, action: string, method = "POST"): IntermediateExecutionGraph {
  const id = `ctrl_${controller.toLowerCase()}_${action.toLowerCase()}`
  return {
    entrypoint: `${method} /api/v1/${action}`,
    method,
    path: `/api/v1/${action}`,
    nodes: [
      { id: "mw_auth", type: "ir:auth_gate", symbol: "auth:sanctum", role: "authentication" },
      { id, type: "ir:business_handler", symbol: `${controller}::${action}`, role: "handler", file: `app/Http/Controllers/${controller}.php` },
    ],
    edges:       [{ from: "mw_auth", to: id, relation: "ir:precedes", traceability: "static" }],
    annotations: [],
  }
}

const augment = (controller: string, action: string) => augmentGraph(graphFor(controller, action), { projectRoot: root })
const isPure = (g: IntermediateExecutionGraph) => g.annotations.some((a) => a.type === "no_side_effect")
const helpers = (g: IntermediateExecutionGraph) =>
  g.nodes.filter((n) => n.type === "ir:authz_check").map((n) => n.symbol)

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "archmind-gaps-"))

  // ---- Gap 1: handlers with no side effect --------------------------------
  put("app/Http/Controllers/PureController.php", `<?php
namespace App\\Http\\Controllers;
use App\\Models\\Company;
use App\\Models\\Task;
use App\\Models\\SystemLog;
class PureController extends BaseController {
  protected $base_filters = ['archive', 'restore'];
  // invoiceninja SubdomainController::index
  public function subdomain() {
    $user = auth()->user();
    $company = $user->company();
    if ($company->subdomain == trim(request()->input('subdomain'))) {
      return response()->json(['message' => 'Current subdomain name.'], 200);
    }
    if (!MultiDB::checkDomainAvailable(request()->input('subdomain'))) {
      return response()->json(['message' => ctrans('texts.subdomain_is_not_available')], 400);
    }
    return response()->json(['message' => 'Domain available'], 200);
  }
  // FilterController::index
  public function filters(Request $request, string $entity) {
    $entity_filters = [];
    switch ($entity) {
      case 'invoice': $entity_filters = ['mark_paid']; break;
    }
    return response()->json(array_merge($this->base_filters, $entity_filters), 200);
  }
  // CompanyController::current
  public function current() {
    $user = auth()->user();
    $company = Company::find($user->company()->id);
    return $this->itemResponse($company);
  }
  // SubscriptionStepsController::check
  public function steps() {
    request()->validate(['steps' => ['required']]);
    return response()->json([], 200);
  }
  // Look-alikes that must NOT be pure
  public function sort(Request $request) {        // TaskController::sort
    foreach ($request->input('task_ids') as $key => $id) {
      $task = Task::query()->where('id', $id)->where('company_id', auth()->user()->company()->id)->first();
      $task->status_order = $key;
      $task->save();
    }
    return response()->json(['message' => 'Ok'], 200);
  }
  public function preview(Request $request) {     // PreviewController::show
    $class = "App\\\\Models\\\\" . $request->input('entity');
    $entity = $class::whereId($this->decodePrimaryKey($request->input('entity_id')))->company()->first();
    return response()->json($entity);
  }
  public function history(Request $request) {     // EmailHistoryController::entityHistory
    $entity = $request->getEntity();
    $data = SystemLog::query()->where('company_id', auth()->user()->company()->id)
      ->when($entity, fn ($q) => $q->where('client_id', $entity->client_id))
      ->whereJsonContains('log->history->entity_id', $request->entity_id)->get();
    return response()->json($data, 200);
  }
  public function report(Request $request) {      // reports/*
    dispatch(new \\App\\Jobs\\Report\\SendToAdmin(auth()->user()->company(), $request->all()));
    return response()->json(['message' => 'queued'], 200);
  }
  public function token(Request $request) {       // OneTimeTokenController::create
    $hash = Str::random(64);
    Cache::put($hash, ['context' => $request->input('context')], 3600);
    return response()->json(['hash' => $hash], 200);
  }
  // Names that merely start like a predicate: can-cel, check-out, is-sue, with-draw
  public function cancel(Request $request) {
    OrderService::cancelOrder($request->input('id'));
    return response()->json([], 200);
  }
  public function checkout(Request $request) {
    OrderService::checkout($request->input('id'));
    return response()->json([], 200);
  }
  public function checkin(Request $request) {
    OrderService::checkIn($request->input('id'));
    return response()->json([], 200);
  }
  public function issue(Request $request) {
    OrderService::issueRefund($request->input('id'));
    return response()->json([], 200);
  }
  public function withdraw(Request $request) {
    OrderService::withdraw($request->input('amount'));
    return response()->json([], 200);
  }
  public function promote(Request $request) {
    OrderService::makeAdmin($request->input('id'));
    return response()->json([], 200);
  }
  public function checksave(Request $request) {
    OrderService::validateAndSave($request->input('id'));
    return response()->json([], 200);
  }
  // Real predicates
  public function predicates(Request $request) {
    $ok = OrderService::canCancel($request->input('id')) && OrderService::isOpen($request->input('id'))
      && OrderService::exists($request->input('id'));
    return response()->json(['ok' => $ok], 200)->withHeaders(['X-Id' => $request->input('id')]);
  }
  // Unknown global functions fed with request data, qualified and dynamic callees
  public function globalfn(Request $request) {
    cancel_order($request->input('id'));
    return response()->json([], 200);
  }
  public function qualified() {
    \\event('order.cancelled');
    return response()->json([], 200);
  }
  public function dynamicfn(Request $request) {
    $action = $request->input('action');
    $action();
    return response()->json([], 200);
  }
  public function dynamicmethod(Request $request) {
    $action = 'cancel';
    Order::first()->$action();
    return response()->json([], 200);
  }
  // Request data reaches the call through something other than a plain assignment
  public function bulkcancel(Request $request) {
    foreach ($request->input('ids') as $id) {
      OrderService::cancelOrder($id);
    }
    return response()->json([], 200);
  }
  public function bulkkeys(Request $request) {
    foreach ($request->input('orders') as $id => $row) { archive_order($id); }
    return response()->json([], 200);
  }
  public function destructured(Request $request) {
    [$id, $reason] = $request->input('pair');
    OrderService::cancelOrder($id);
    return response()->json([], 200);
  }
  public function arrayitem(Request $request) {
    $data = [];
    $data['id'] = $request->input('id');
    OrderService::cancelOrder($data);
    return response()->json([], 200);
  }
  public function appended(Request $request) {
    $ref = 'order-';
    $ref .= $request->input('id');
    OrderService::cancelOrder($ref);
    return response()->json([], 200);
  }
  public function closureparam(Request $request) {
    collect($request->input('ids'))->map(function ($id) { return OrderService::cancelOrder($id); });
    return response()->json([], 200);
  }
  public function closureargs(Request $request) {
    array_merge(array_map(fn ($id) => OrderService::cancelOrder($id), $request->input('ids')));
    return response()->json([], 200);
  }
  public function storedclosure(Request $request) {
    $cancel = function ($id) { return OrderService::cancelOrder($id); };
    collect($request->input('ids'))->map($cancel);
    return response()->json([], 200);
  }
  public function storedvariadic(Request $request) {
    $cancel = fn (...$ids) => OrderService::cancelOrder($ids);
    collect($request->input('ids'))->map($cancel);
    return response()->json([], 200);
  }
  public function pregmatch(Request $request) {
    preg_match('/order-(\\d+)/', $request->input('ref'), $matches);
    OrderService::cancelOrder($matches[1]);
    return response()->json([], 200);
  }
  // Still pure: a loop over constants, a loop that only reads
  public function readloop(Request $request) {
    $ok = [];
    foreach (['a', 'b'] as $key) { $ok[] = Registry::lookup($key); }
    foreach ($request->input('ids') as $id) { $ok[] = OrderService::isOpen($id); }
    return response()->json($ok, 200);
  }
  // The receiver carries the request data
  public function receiver(Request $request) {
    $order = $request->order();
    $order->cancel();
    return response()->json([], 200);
  }
  public function persist(StoreOrderRequest $request) {
    $request->persist();
    return response()->json([], 200);
  }
  // Writes two helpers away, and through self::
  public function nested() {
    $this->stepOne();
    return response()->json([], 200);
  }
  private function stepOne() { $this->stepTwo(); }
  private function stepTwo() { Order::query()->delete(); }
  public function selfcall() {
    self::stepTwo();
    return response()->json([], 200);
  }
  public function parentcall() {
    parent::wipe();
    return response()->json([], 200);
  }
  // Returns a route-bound record: not the caller's own data
  public function bound(Task $task) {
    return response()->json($task, 200);
  }
  // Still pure: known functions, a pure helper chain, recursion
  public function shaped(Request $request) {
    $name = \\trim(strtolower($request->input('name')));
    return $name === '' ? $this->shapeOne() : response()->json(['name' => $name], 200);
  }
  private function shapeOne() { return $this->shapeTwo(); }
  private function shapeTwo() { return rand() ? $this->shapeOne() : response()->json([], 200); }
  public function inherited() {
    $this->purgeEverything();
    return response()->json([], 200);
  }
}
`)

  // ---- Gap 2: writes only to the caller, through a variable ---------------
  put("app/Http/Controllers/AccountController.php", `<?php
namespace App\\Http\\Controllers;
use Illuminate\\Http\\Request;
class AccountController extends BaseController {
  // ConnectedAccountController::handleGmailOauth
  public function gmail(Request $request) {
    $logged_in_user = auth()->user();
    $logged_in_user->update(['oauth_provider_id' => 'google', 'oauth_user_id' => $request->input('id')]);
    return response()->json([], 200);
  }
  // Look-alike: the caller's company is shared with every other user
  public function rename(Request $request) {
    $user = auth()->user();
    $user->company->update(['name' => $request->input('name')]);
    return response()->json([], 200);
  }
  // TwilioController::confirm: saves the caller AND the account shared by the company
  public function confirm(Request $request) {
    $user = auth()->user();
    $account = $user->company()->account;
    if ($request->input('code') == $account->code) {
      $account->account_sms_verified = true;
      $account->save();
      $user = auth()->user();
      $user->verified_phone_number = true;
      $user->save();
    }
    return response()->json([], 200);
  }
  // The shared write sits in a same-class helper (ConnectedAccountController::activateGmail)
  public function activate(Request $request) {
    $user = auth()->user();
    $user->update(['oauth_provider_id' => 'google']);
    $this->activateCompany($user);
    return response()->json([], 200);
  }
  private function activateCompany(User $user) {
    $company = $user->company();
    $company->settings = ['email_sending_method' => 'gmail'];
    $company->save();
  }
  // The shared write is two helpers away
  public function deep(Request $request) {
    $user = auth()->user();
    $user->update(['oauth_provider_id' => 'google']);
    $this->deepOne($user);
    return response()->json([], 200);
  }
  private function deepOne(User $user) { $this->activateCompany($user); }
  // The helper only writes the caller it was given
  public function verifyself(Request $request) {
    $user = auth()->user();
    $user->update(['phone' => $request->input('phone')]);
    $this->markVerified($user);
    return response()->json([], 200);
  }
  private function markVerified(User $account_user) {
    $account_user->verified = true;
    $account_user->save();
  }
  // $user stops being the caller
  public function reassigned(Request $request) {
    $user = auth()->user();
    $user = User::find($request->input('id'));
    $user->delete();
    return response()->json([], 200);
  }
  public function branch(Request $request) {
    $user = auth()->user();
    if ($request->has('id')) {
      $user = User::find($request->input('id'));
    }
    $user->delete();
    return response()->json([], 200);
  }
  public function elsebranch(Request $request) {
    if ($request->has('id')) {
      $user = User::find($request->input('id'));
    } else {
      $user = auth()->user();
    }
    $user->delete();
    return response()->json([], 200);
  }
  public function loop(Request $request) {
    $user = auth()->user();
    foreach (User::whereIn('id', $request->input('ids'))->get() as $user) {
      $user->delete();
    }
    return response()->json([], 200);
  }
  public function closure(Request $request) {
    $user = auth()->user();
    User::whereIn('id', $request->input('ids'))->get()->each(function ($user) {
      $user->delete();
    });
    return response()->json([], 200);
  }
  // ConnectedAccountController::handleMicrosoftOauth: $user becomes the caller
  public function becomes(Request $request) {
    $user = $this->graphUser;
    if ($user) {
      $email = $user->getUserPrincipalName();
      $user = auth()->user();
      $user->update(['email' => $email]);
      $user->save();
    }
    return response()->json([], 200);
  }
  // A record reached through the caller's own relation is the caller's too
  public function ownpost(Request $request) {
    $user = auth()->user();
    $post = $user->posts()->where('id', $request->input('id'))->first();
    $post->delete();
    $user->update(['last_deleted' => now()]);
    return response()->json([], 200);
  }
}
`)

  // ---- Gap 3 (not closed): lookup keyed by an unguessable secret -------------
  put("app/Http/Controllers/PaymentController.php", `<?php
namespace App\\Http\\Controllers;
use App\\Models\\PaymentHash;
use Illuminate\\Http\\Request;
class PaymentController extends Controller {
  // ClientPortal\\PaymentController::credit_response
  public function credit(Request $request) {
    $payment_hash = PaymentHash::where('hash', $request->input('payment_hash'))->first();
    $payment_hash->payment->service()->applyCredits($payment_hash)->save();
    return redirect()->back();
  }
}
`)

  // ---- Gap 4: caller-scoped query in a helper, caller held in a variable ---
  put("app/Http/Controllers/QuoteController.php", `<?php
namespace App\\Http\\Controllers;
use App\\Models\\QuoteInvitation;
use Illuminate\\Http\\Request;
class QuoteController extends Controller {
  // ClientPortal\\QuoteController::download
  public function download(Request $request) {
    return $this->downloadQuotePdf((array) $request->quotes);
  }
  protected function downloadQuotePdf(array $ids) {
    $client_contact = auth()->guard('contact')->user();
    $invitations = QuoteInvitation::query()->whereIn('quote_id', $ids)
      ->where('client_contact_id', $client_contact->id)->get();
    return response()->streamDownload(fn () => print($invitations->count()), 'quotes.zip');
  }
  // Look-alike: company-wide scope, not the caller
  public function all(Request $request) {
    $user = auth()->user();
    $invitations = QuoteInvitation::query()->whereIn('quote_id', $request->quotes)
      ->where('company_id', $user->company_id)->get();
    $invitations->each->delete();
    return response()->json([], 200);
  }
}
`)
})

afterAll(() => rmSync(root, { recursive: true, force: true }))

describe("gap 1: handlers with no side effect are annotated no_side_effect", () => {
  it.each(["subdomain", "filters", "current", "steps", "predicates", "shaped", "readloop"])("%s is pure", (action) => {
    expect(isPure(augment("PureController", action))).toBe(true)
  })

  it.each([
    ["sort", "writes a task"],
    ["preview", "loads a record by a request id"],
    ["history", "queries with request data"],
    ["report", "dispatches a job"],
    ["token", "writes to the cache"],
    ["inherited", "calls an unknown inherited method"],
    ["cancel", "cancelOrder is not can…"],
    ["checkout", "checkout is not check…"],
    ["checkin", "checkIn changes state"],
    ["issue", "issueRefund is not is…"],
    ["withdraw", "withdraw is not with…"],
    ["promote", "makeAdmin is not make()"],
    ["checksave", "validateAndSave writes"],
    ["globalfn", "cancel_order() is unknown"],
    ["qualified", "\\event() dispatches"],
    ["dynamicfn", "the function is chosen by the request"],
    ["dynamicmethod", "the method is dynamic"],
    ["bulkcancel", "foreach over request ids"],
    ["bulkkeys", "foreach keys come from the request"],
    ["destructured", "destructured request data"],
    ["arrayitem", "request data stored in an array"],
    ["appended", "request data appended to a string"],
    ["closureparam", "closure parameter of a request collection"],
    ["closureargs", "array_map over request ids"],
    ["storedclosure", "a closure kept in a variable"],
    ["storedvariadic", "a variadic closure kept in a variable"],
    ["pregmatch", "preg_match fills $matches from the request"],
    ["receiver", "the receiver comes from the request"],
    ["persist", "a custom FormRequest method"],
    ["nested", "the second helper writes"],
    ["selfcall", "self:: helper writes"],
    ["parentcall", "parent:: is not in the file"],
    ["bound", "returns a route-bound record"],
  ])("%s is not pure (%s)", (action) => {
    expect(isPure(augment("PureController", action))).toBe(false)
  })
})

describe("gap 2: writes through a caller variable are scoped to the caller", () => {
  it("$logged_in_user = auth()->user(); $logged_in_user->update(...)", () => {
    expect(helpers(augment("AccountController", "gmail"))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^scoped to caller/)]),
    )
  })

  it("$user->company->update(...) reaches a shared parent: no authz fact", () => {
    expect(helpers(augment("AccountController", "rename"))).toEqual([])
  })

  it.each([
    ["confirm", "also saves the shared account"],
    ["activate", "a helper saves the shared company"],
    ["deep", "a helper's helper saves the shared company"],
    ["reassigned", "$user is overwritten with another user"],
    ["branch", "$user may be another user"],
    ["elsebranch", "$user may be another user from the if branch"],
    ["loop", "foreach rebinds $user"],
    ["closure", "a closure parameter shadows $user"],
  ])("%s: no authz fact (%s)", (action) => {
    expect(helpers(augment("AccountController", action))).toEqual([])
  })

  it.each([
    ["verifyself", "the helper writes the caller it receives"],
    ["becomes", "$user is the caller from its last assignment on"],
    ["ownpost", "the other write goes through the caller's own relation"],
  ])("%s: scoped to caller (%s)", (action) => {
    expect(helpers(augment("AccountController", action))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^scoped to caller/)]),
    )
  })
})

// Holding the secret does authorize this handler, but telling which writes it covers took
// more guessing than one false positive is worth: it stays reported.
describe("gap 3: a lookup keyed by a secret is not an authz fact", () => {
  it("PaymentHash::where('hash', $request->input('payment_hash'))", () => {
    expect(helpers(augment("PaymentController", "credit"))).toEqual([])
    expect(isPure(augment("PaymentController", "credit"))).toBe(false)
  })
})

describe("gap 4: caller-scoped query inside a helper, caller held in a variable", () => {
  it("where('client_contact_id', $client_contact->id) in downloadQuotePdf()", () => {
    expect(helpers(augment("QuoteController", "download"))).toEqual(
      expect.arrayContaining([expect.stringMatching(/^query scoped to caller/)]),
    )
  })

  it("where('company_id', $user->company_id) is a shared key: no authz fact", () => {
    expect(helpers(augment("QuoteController", "all"))).toEqual([])
  })
})

/**
 * Adversarial review: handlers that looked harmless because a call was not on a list of
 * known writes. Only known-safe calls may drop a finding.
 */
describe("only known-safe handlers lose the finding", () => {
  const cases = (name: string, handlers: Record<string, string>) => {
    put(`app/Http/Controllers/${name}.php`, `<?php
namespace App\\Http\\Controllers;
class ${name} extends Controller {
  private function payload() { return request()->all(); }
  private function label() { return trim(request('name')); }
${Object.entries(handlers).map(([k, v]) => `  public function ${k}(Request $request) { ${v} return response()->json([]); }`).join("\n")}
}
`)
  }
  const ACTS: Record<string, string> = {
    requestHelper:  `OrderService::cancelOrder(request('id'));`,
    requestField:   `OrderService::cancelOrder($this->request->input('id'));`,
    superglobal:    `OrderService::cancelOrder($_POST['id']);`,
    routeParameter: `OrderService::cancelOrder(Route::current()->parameter('id'));`,
    artisan:        `Artisan::call('migrate:fresh');`,
    dbStatement:    `DB::statement('DELETE FROM orders');`,
    noArgument:     `OrderService::purgeAll();`,
    sharedParent:   `auth()->user()->company()->purgeData();`,
    augmented:      `$c = Company::first(); $c->credits += 10;`,
    incremented:    `$c = Company::first(); $c->credits++;`,
    prefixLookalike: `Account::first()->withdrawFunds();`,
    http:           `Http::get('https://example.test/cancel');`,
    helperFunction: `cancel_all_orders();`,
    constructor:    `new OrderPurger();`,
    callableName:   `collect([1])->map('cancel_order');`,
    secondHalf:     `PaymentService::validateAndCharge($request->id);`,
    makeAnything:   `OrderFactory::make($request->all());`,
    filterCallable: `array_filter([1], 'cancel_order');`,
    readsByRequest: `$o = Order::find(request('id'));`,
  }
  const READS: Record<string, string> = {
    configuredFile: `$v = trim(file_get_contents(config('app.version_url')));`,
    makeValue:      `$v = Validator::make($request->all(), ['a' => 'required']); $h = Hash::make($request->password);`,
    orFail:         `$v = ThingService::checkOrFail($request->id);`,
    ruleObject:     `request()->validate(['steps' => ['required', new Steps()]]);`,
    redirect:       `if (!auth()->user()) { return redirect()->route('login'); }`,
    logging:        `Log::info('seen', ['ip' => $request->ip()]);`,
  }
  // Each one also saves the caller, which must not authorize the rest.
  const BEYOND: Record<string, string> = {
    push:            `$a = Account::find($request->id); $a->push();`,
    service:         `OrderService::cancelOrder($request->id);`,
    traitMethod:     `$this->closeAccount($request->id);`,
    job:             `DeleteAccount::dispatch($request->id);`,
    ownRoles:        `$user->roles()->sync($request->input('roles'));`,
    assignRole:      `$user->assignRole($request->input('name'));`,
    roleColumn:      `$user->update(['role' => $request->input('r')]);`,
    roleProperty:    `$user->is_admin = true;`,
    companyColumn:   `$user->update(['company_id' => $request->input('c')]);`,
    companyOnly:     `$user->update($request->only(['name', 'company_id']));`,
    companyProperty: `$user->current_team_id = $request->input('t');`,
    companyVariable: `$data['company_id'] = $request->input('c'); $user->update($data);`,
    sharedHop:       `$user->posts()->first()->company()->delete();`,
    otherAsArgument: `$o = Order::find($request->id); $user->approve($o);`,
    foreignProperty: `$o = Order::first(); $o->paid = true;`,
    massAll:         `$user->update($request->all());`,
    massExcept:      `$user->fill($request->except('password'));`,
    massNested:      `$user->update($request->input('user'));`,
    massSuperglobal: `$user->forceFill($_POST);`,
    massVariable:    `$data = $request->all(); $data['name'] = 'x'; $user->update($data);`,
    massMerged:      `$user->update(array_merge(['name' => 'x'], $request->all()));`,
    massSpread:      `$user->update(['name' => 'x', ...$request->all()]);`,
    onlyRequestKeys: `$user->update($request->only($request->input('fields')));`,
    onlyVariable:    `$f = $request->input('fields'); $user->update($request->only($f));`,
    chainedFill:     `$user->fill(['name' => 'x'])->forceFill($request->all())->save();`,
    chainedVariable: `$same = $user->fill(['name' => 'x']); $same->update($request->all());`,
    helperPayload:   `$user->update($this->payload());`,
    helperVariable:  `$data = $this->payload(); $user->update($data);`,
    helperSpread:    `$user->update(['name' => 'x', ...$this->payload()]);`,
    helperLoop:      `foreach ($this->payload() as $row) { $user->update($row); }`,
    arrayAccess:     `$user[$request->input('k')] = $request->input('v'); $user->save();`,
    newQuery:        `$user->newQuery()->update(['name' => 'x']);`,
    staticQuery:     `$user::where('id', '>', 1)->delete();`,
    requestKey:      `$user->update([$request->input('k') => $request->input('v')]);`,
    requestSubscript: `$data = []; $data[$request->input('k')] = 1; $user->update($data);`,
  }
  const SELF: Record<string, string> = {
    profile:      `$user->update($request->only(['name', 'email']));`,
    property:     `$user->name = $request->input('name');`,
    ownRelation:  `$user->posts()->where('id', $request->id)->delete();`,
    ownRecord:    `$post = $user->posts()->find($request->id); $post->delete();`,
    chained:      `$user->fill($request->only('name', 'email'))->save();`,
    arrayColumn:  `$user['name'] = $request->input('name');`,
    helperValue:  `$user->update(['name' => $this->label()]);`,
    constant:     `$data = ['seen' => 1]; $user->update($data);`,
    validated:    `$user->update($request->validated());`,
    fromVariable: `$data = $request->only(['name']); $data['email'] = $request->email; $user->update($data);`,
    merged:       `$user->update(array_filter(array_merge($request->only(['name']), ['seen' => 1])));`,
    password:     `$user->update(['password' => Hash::make($request->password)]);`,
    sessionReset: `Auth::logout(); $request->session()->invalidate();`,
    redirects:    `return redirect()->route('profile.show');`,
  }

  beforeAll(() => {
    cases("ActsController", ACTS)
    cases("ReadsController", READS)
    const saving = (h: Record<string, string>) =>
      Object.fromEntries(Object.entries(h).map(([k, v]) => [k, `$user = auth()->user(); $user->save(); ${v}`]))
    cases("BeyondController", saving(BEYOND))
    cases("SelfController", saving(SELF))
    // the same filters with the caller inline and in a variable
    cases("QueryController", Object.fromEntries(
      [["Inline", "auth()->id()"], ["Variable", "$user->id"]].flatMap(([form, me]) =>
        Object.entries({ ...WIDE, ...OWN }).map(([k, v]) => [k + form, `$user = auth()->user(); ${v.replaceAll("ME", me)}`])),
    ))
  })
  const WIDE: Record<string, string> = {
    notEqual:    `Post::query()->where('user_id', '!=', ME)->delete();`,
    orWhere:     `Post::query()->where('user_id', ME)->orWhere('id', $request->id)->delete();`,
    orBoolean:   `Post::query()->where('id', 1)->where('user_id', '=', ME, 'or')->delete();`,
    otherWrite:  `$n = Post::query()->where('user_id', ME)->count(); Invoice::find($request->id)->delete();`,
    requestUser: `Post::query()->where('user_id', $request->input('u', ME))->delete();`,
    fallback:    `Post::query()->where('user_id', $request->u ?? ME)->delete();`,
    manager:     `Post::query()->where('user_id', $user->manager_id)->delete();`,
    companyHead: `Post::query()->where('user_id', $user->company->owner_id)->delete();`,
    magicWhere:  `Post::query()->whereUserId($request->input('u', ME))->delete();`,
  }
  const OWN: Record<string, string> = {
    ownColumn:   `Invoice::query()->where('client_id', $user->client_id)->delete();`,
    own:         `Post::query()->where('user_id', ME)->where('id', $request->id)->delete();`,
    ownOperator: `Post::query()->where('user_id', '=', ME)->delete();`,
    ownMagic:    `Post::query()->whereUserId(ME)->delete();`,
  }
  const forms = (o: object) => Object.keys(o).flatMap((k) => [`${k}Inline`, `${k}Variable`])

  test.each(Object.keys(ACTS))("%s is not pure", (action) => {
    expect(isPure(augment("ActsController", action))).toBe(false)
  })
  test.each(Object.keys(READS))("%s is pure", (action) => {
    expect(isPure(augment("ReadsController", action))).toBe(true)
  })
  test.each(Object.keys(BEYOND))("saving the caller does not authorize %s", (action) => {
    expect(helpers(augment("BeyondController", action))).toEqual([])
  })
  test.each(Object.keys(SELF))("%s only touches the caller", (action) => {
    expect(helpers(augment("SelfController", action)).length).toBeGreaterThan(0)
  })
  test.each(forms(WIDE))("a filter on the caller does not authorize %s", (action) => {
    expect(helpers(augment("QueryController", action))).toEqual([])
  })
  test.each(forms(OWN))("a filter on the caller authorizes the caller's rows: %s", (action) => {
    expect(helpers(augment("QueryController", action))).toEqual([expect.stringContaining("query scoped to caller")])
  })
})
