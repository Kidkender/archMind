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

  // ---- Gap 3: lookup keyed by an unguessable secret ------------------------
  put("app/Http/Controllers/PaymentController.php", `<?php
namespace App\\Http\\Controllers;
use App\\Models\\PaymentHash;
use App\\Models\\Payment;
use Illuminate\\Http\\Request;
class PaymentController extends Controller {
  // ClientPortal\\PaymentController::credit_response
  public function credit(Request $request) {
    $payment_hash = PaymentHash::where('hash', $request->input('payment_hash'))->first();
    $payment_hash->payment->service()->applyCredits($payment_hash)->save();
    return redirect()->back();
  }
  // Look-alike: an ordinary id, not a secret
  public function refund(Request $request) {
    $payment = Payment::where('id', $request->input('payment_id'))->first();
    $payment->refund();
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
  it.each(["subdomain", "filters", "current", "steps", "predicates"])("%s is pure", (action) => {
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

describe("gap 3: a lookup keyed by a secret from the request is an authz fact", () => {
  it("PaymentHash::where('hash', $request->input('payment_hash'))", () => {
    expect(helpers(augment("PaymentController", "credit"))).toContain("lookup by secret(hash)")
  })

  it("Payment::where('id', $request->input('payment_id')) is not", () => {
    expect(helpers(augment("PaymentController", "refund"))).toEqual([])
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
