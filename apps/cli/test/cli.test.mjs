// End-to-end: runs the built CLI (npm run build first) on a small Laravel project.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { after, beforeEach, test } from "node:test"
import { fileURLToPath } from "node:url"

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.cjs")
const dirs = []
let app

function put(rel, body) {
  mkdirSync(dirname(join(app, rel)), { recursive: true })
  writeFileSync(join(app, rel), body)
}

function routes(middleware) {
  put("routes/api.php", `<?php
use Illuminate\\Support\\Facades\\Route;
use App\\Http\\Controllers\\VaultController;
Route::delete('/vaults/{id}', [VaultController::class, 'destroy'])${middleware};
`)
}

function archmind(...args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args, "--project", app], { encoding: "utf-8" })
  return { status, stdout, stderr }
}

beforeEach(() => {
  app = mkdtempSync(join(tmpdir(), "archmind-cli-"))
  dirs.push(app)
  put("composer.json", JSON.stringify({ require: { "laravel/framework": "^11.0" } }))
  put("app/Http/Controllers/VaultController.php", `<?php
namespace App\\Http\\Controllers;
use App\\Models\\Vault;
class VaultController extends Controller {
  public function destroy(string $id) { Vault::findOrFail($id)->delete(); return response()->noContent(); }
}
`)
  routes("->middleware('auth:sanctum')")
})
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })))

const baselineFile = () => join(app, ".archmind", "baselines", "topology-main.json")

for (const [verify, update] of [[["verify"], ["verify", "--update"]], [["baseline", "verify"], ["baseline", "update"]]]) {
  const name = verify.join(" ")

  test(`${name}: a missing baseline exits 2 and names the file and the command`, () => {
    const r = archmind(...verify)
    assert.equal(r.status, 2, r.stdout + r.stderr)
    assert.ok(r.stderr.includes(baselineFile()), r.stderr)
    assert.ok(r.stderr.includes(`archmind ${update.join(" ")} --project ${app}`), r.stderr)
  })

  test(`${name}: a mistyped label exits 2`, () => {
    assert.equal(archmind(...update).status, 0)
    const r = archmind(...verify, "--label", "typo")
    assert.equal(r.status, 2)
    assert.match(r.stderr, /--label typo/)
  })

  test(`${name}: passes when nothing changed, fails when auth is dropped`, () => {
    assert.equal(archmind(...update).status, 0)
    assert.equal(archmind(...verify).status, 0)
    routes("")
    const r = archmind(...verify)
    assert.equal(r.status, 1)
    assert.match(r.stderr, /ir:auth_gate/)
  })

  test(`${name}: a project with no routes exits 2 and saves no baseline`, () => {
    put("routes/api.php", "<?php\n")
    assert.equal(archmind(...update).status, 2)
    assert.equal(existsSync(baselineFile()), false)
    assert.equal(archmind(...verify).status, 2)
  })

  test(`${name}: a baseline saved with no routes does not pass`, () => {
    assert.equal(archmind(...update).status, 0)
    const saved = JSON.parse(readFileSync(baselineFile(), "utf-8"))
    writeFileSync(baselineFile(), JSON.stringify({ ...saved, entries: {} }))
    assert.equal(archmind(...verify).status, 2)
  })
}

test("context: the risk level reflects the findings", () => {
  const context = () => JSON.parse(archmind("context", "DELETE /vaults/{id}", "--json").stdout)
  const { security } = context()
  assert.equal(security.risk_level, "HIGH")
  assert.ok(security.findings.some((f) => f.type === "missing_authorization"))

  put("archmind.json", JSON.stringify({ ignoreFindings: ["missing_authorization"] }))
  assert.ok(!context().security.findings.some((f) => f.type === "missing_authorization"))
})
