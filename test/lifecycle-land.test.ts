import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow, recipeApprovalHash } from "../src/harness/state.ts";
import { sourceHash, type WorkflowV2, type Plan, type Review } from "../src/harness/model.ts";
import { defaultLifecycleConfig, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import * as life from "../src/harness/lifecycle-state.ts";
import { landReadiness, prepareLand, landPullRequest, acceptObservedMerge, landAuthorityHash, landWaitVerdict } from "../src/harness/lifecycle-land.ts";
import { SECURITY_ACCEPTED_REPEAT, SECURITY_DOWNGRADED } from "../src/harness/security-convergence.ts";
import { fakeRunner } from "./helpers/runner.ts";
import { markDraftReady } from "../src/harness/draft-ready.ts";
import { mkdtemp, mkdir, rm, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readWorkflow, updateWorkflow } from "../src/harness/store.ts";
import { readGitHubLand } from "../src/harness/lifecycle-github-land.ts";
import { GitHubReadClient } from "../src/harness/lifecycle-github-read.ts";
import { recordLifecycleReview } from "../src/harness/lifecycle-review-facts.ts";
import { Value } from "typebox/value";
import { LandFactsSchema, type LandFacts } from "../src/harness/land-schema.ts";
const at = "2026-01-01T00:00:00Z", repo = "acme/app", head = "b".repeat(40), base = "a".repeat(40), merge = "f".repeat(40), fp = "c".repeat(64);
function workflow(mode: "ask" | "auto" = "ask", repository = repo): WorkflowV2 {
 const block = defaultLifecycleConfig(repository, "main"); block.land.mode = mode;
 const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo: repository }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } };
 let lifecycle = life.initializeLifecycle({ workflowId: "root", issue: 42, repo: repository }, pin);
 lifecycle = life.bindLifecycleSubject(lifecycle, { id: "subject", repo: repository, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: fp, mergedSha: null }, { id: "adopt", source: "person", at });
 lifecycle = life.reserveLifecycleOperation(lifecycle, { id: "review1", key: "r1", kind: "review", subjectId: "subject", targetId: null, correlationId: "review1", retryOf: null }, { id: "review-decision", kind: "review", subjectId: "subject", targetId: null, configHash: pin.accepted.blockHash, source: "person", at }, "process", at);
 lifecycle = life.confirmLifecycleOperation(lifecycle, { operationId: "review1", correlationId: "review1", subjectId: "subject", targetId: null, externalId: "review1", verifiedSubjectId: "subject", outcome: "succeeded", at });
 lifecycle.approvals.push({ id: "local-review", subjectId: "subject", provider: "local", reviewer: "fixture/reviewer", state: "approved", externalId: "review1", at });
 const state = createWorkflow({ number: 42, title: "Feature", body: "Original scope", url: `https://github.com/${repository}/issues/42`, hash: sourceHash("Feature", "Original scope") }, { root: "/fixture", commonDir: "/fixture/.git", branch: "feat/work", baseCommit: base }, "root", at);
 const plan: Plan = { classification: { type: "add", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Objective", approach: "Extend", scope: ["app"], outOfScope: ["infra"], cases: [{ id: "D1", description: "works", command: "npm test" }], lenses: [], executor: { mode: "inline", writers: 0 } };
 state.recipe = { ...plan, route: "direct" }; state.approval = { sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), at }; state.phase = "review"; state.lifecycle = lifecycle; state.publication = { status: "opened", head, number: 42, url: `https://github.com/${repository}/pull/42` }; state.pullRequest = { number: 42, url: state.publication.url, head, branch: "feat/work", base: "main", ownership: "adopted" };
 state.steps = [{ id: "C1", title: "Feature", cases: ["D1"], status: "done", red: "red", green: "green", commit: head }]; return state;
}
const pull = (repository = repo) => ({ number: 42, state: "open", draft: false, merged: false, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", user: { login: "author" }, head: { sha: head, ref: "feat/work", repo: { full_name: repository } }, base: { sha: base, ref: "main", repo: { full_name: repository } } });
const facts = (repository = repo) => ({ complete: true, localVerified: true, baseUpToDate: true, reviewerPermissions: [{ login: "ada", permission: "write" }], repo: repository, number: 42, headSha: head, baseSha: base, contentHash: fp, pull: pull(repository),
 checkState: "success", checks: [{ id: 101, context: "cierre", appId: 1, source: "check-run", state: "success" }], findings: [], problems: [],
 reviews: [{ id: 123, user: { login: "ada" }, state: "APPROVED", commit_id: head, submitted_at: at, body: "" }],
 protection: { status: "known", requiredChecks: [{ context: "cierre", appId: 1 }], requiredReviewCount: 1, constraints: new Array<string>(), allowedMethods: ["squash", "merge"], actorCanPush: true },
});
const risk = (r: WorkflowV2) => ({ risk: "low", source: "policy", authorityHash: landAuthorityHash(r), scopeHash: recipeApprovalHash(r) });
function shipKnown(r: WorkflowV2) { assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status === "enabled") { const p = structuredClone(r.lifecycle.pins[0]!); p.accepted.block.ship = { status: "manual", targets: [] }; p.accepted.blockHash = lifecycleHash(p.accepted.block); r.lifecycle = life.applyLifecyclePin(r.lifecycle, p); } return r; }

test("ready es un estado durable sin merge ni entrega y contiene el resumen del SHA/alcance", () => {
 const r = workflow(); const readiness = landReadiness(r, facts(), risk(r)); assert.equal(readiness.ready, true); assert.equal(readiness.auto, false);
 const ready = prepareLand(r, facts(), risk(r), at); assert.equal(ready.phase, "land"); assert.equal(ready.lifecycle.status, "enabled"); if (ready.lifecycle.status === "enabled") assert.equal(ready.lifecycle.stage, "ready");
 assert.equal(r.phase, "review"); assert.equal(ready.status, "active"); assert.match(readiness.summary, /Objective/); assert.match(readiness.summary, new RegExp(head)); assert.match(readiness.summary, /infra/); assert.deepEqual(ready.publication, r.publication);
});

for (const problem of ["unknown-rules", "missing-review", "dismissed", "changes-requested", "wrong-app", "draft", "unknown-merge", "method", "stale-head", "missing-local-review", "reviewer-ineligible", "strict-behind", "local-not-verified"]) test(`${problem} no acredita listo para merge`, () => {
 const r = workflow(), f = facts();
 if (problem === "unknown-rules") f.protection.status = "unknown";
 if (problem === "missing-review") f.reviews = [];
 if (problem === "dismissed") f.reviews[0]!.state = "DISMISSED";
 if (problem === "changes-requested") f.reviews[0]!.state = "CHANGES_REQUESTED";
 if (problem === "wrong-app") f.checks[0]!.appId = 2;
 if (problem === "draft") f.pull.draft = true;
 if (problem === "unknown-merge") f.pull.mergeable_state = "unknown";
 if (problem === "method") f.protection.allowedMethods = ["merge"];
 if (problem === "stale-head") f.headSha = "d".repeat(40);
 if (problem === "reviewer-ineligible") f.reviewerPermissions[0]!.permission = "read";
 if (problem === "strict-behind") { f.baseUpToDate = false; f.protection.constraints = ["strict_required_status_checks"]; }
 if (problem === "local-not-verified") f.localVerified = false;
 if (problem === "missing-local-review" && r.lifecycle.status === "enabled") r.lifecycle.approvals = [];
 assert.equal(landReadiness(r, f, risk(r)).ready, false); assert.throws(() => prepareLand(r, f, risk(r), at));
});

// Land espera el CI (#119, #122): cada lectura de GitHub es lista, pendiente (vale esperar) o fallo (esperar no lo
// arregla). Ej.: `cierre` en curso → pendiente; `cierre` en rojo → fallo enseguida, sin esperar los 30 min.
type Facts = LandFacts;
const typedFacts = (): LandFacts => { const f = facts(); if (!Value.Check(LandFactsSchema, f)) throw new Error("fixture Land inválida"); return f; };
const verdictTable: [string, (f: Facts) => void, "listo" | "pendiente" | "fallo", RegExp | null, boolean?][] = [
 ["todo en verde", () => {}, "listo", null],
 ["PR en draft", f => { f.pull.draft = true; }, "fallo", /^El PR sigue en draft$/],
 ["PR cerrado", f => { f.pull.state = "closed"; }, "fallo", /^El PR está cerrado$/],
 ["PR mergeado", f => { f.pull.state = "closed"; f.pull.merged = true; }, "fallo", /^El PR ya se mergeó$/],
 ["check en failure", f => { f.checks[0]!.state = "failure"; f.checkState = "failure"; }, "fallo", /^Falló el check `cierre`$/],
 ["dos checks en failure", f => { f.checks = [{ ...f.checks[0]!, state: "failure" }, { id: 102, context: "lint", appId: 1, source: "check-run", state: "failure" }]; f.checkState = "failure"; }, "fallo", /^Fallaron los checks `cierre`, `lint`$/],
 ["mergeable false", f => { f.pull.mergeable = false; }, "fallo", /^El PR tiene conflictos con main$/],
 ["dirty", f => { f.pull.mergeable_state = "dirty"; }, "fallo", /^El PR tiene conflictos con main$/],
 ["behind", f => { f.pull.mergeable_state = "behind"; }, "fallo", /^El PR está atrás de main/],
 ["check skipped/neutral", f => { f.checks[0]!.state = "unknown"; f.checkState = "unknown"; }, "fallo", /^El check `cierre` terminó sin resultado/],
 ["comentario nuevo sin disposición", f => { f.findings = [{ externalId: "c1", source: "comment", reviewer: "ada", body: "Falta el caso 3", commitSha: null, binding: "unbound", path: null, line: null, resolved: null, outdated: false }]; }, "fallo", /comentario o hallazgo nuevo sin atender/],
 ["check en failure y otro pendiente: manda el fallo", f => { f.checks = [{ ...f.checks[0]!, state: "failure" }, { id: 102, context: "lint", appId: 1, source: "check-run", state: "pending" }]; f.checkState = "failure"; }, "fallo", /^Falló el check `cierre`$/],
 ["conflictos con un check pendiente: manda el fallo", f => { f.pull.mergeable_state = "dirty"; f.checks[0]!.state = "pending"; f.checkState = "pending"; }, "fallo", /conflictos/],
 ["mergeable null", f => { f.pull.mergeable = null; }, "pendiente", /^GitHub todavía no calculó si se puede mergear$/],
 ["mergeable_state unknown", f => { f.pull.mergeable_state = "unknown"; }, "pendiente", /^GitHub todavía no calculó si se puede mergear$/],
 ["check pending", f => { f.checks[0]!.state = "pending"; f.checkState = "pending"; f.pull.mergeable_state = "blocked"; }, "pendiente", /^GitHub todavía no terminó `cierre`$/],
 ["checkState pending", f => { f.checkState = "pending"; }, "pendiente", /^GitHub todavía tiene checks en curso$/],
 ["check requerido ausente", f => { f.checks = []; f.checkState = "unknown"; }, "pendiente", /^GitHub todavía no empezó el check requerido `cierre`$/],
 ["check requerido ausente y unstable", f => { f.checks = []; f.checkState = "unknown"; f.pull.mergeable_state = "unstable"; }, "pendiente", /no empezó el check requerido `cierre`/],
 ["blocked con todo en verde: un sondeo de gracia", f => { f.pull.mergeable_state = "blocked"; }, "pendiente", /bloquea el merge/, true],
 ["blocked con todo en verde, ya sin gracia", f => { f.pull.mergeable_state = "blocked"; }, "fallo", /^GitHub bloquea el merge con todo en verde \(estado `blocked`\)/, false],
 ["unstable con todo en verde, ya sin gracia", f => { f.pull.mergeable_state = "unstable"; }, "fallo", /estado `unstable`/, false],
 ["otro estado de GitHub", f => { f.pull.mergeable_state = "has_hooks"; }, "fallo", /estado `has_hooks`/],
];
for (const [label, change, status, reason, grace = true] of verdictTable) test(`clasificación de Land: ${label} → ${status}`, () => {
 const r = workflow(), f = typedFacts(); change(f);
 const verdict = landWaitVerdict(r, f, { blockedGrace: grace });
 assert.equal(verdict.status, status, verdict.status === "listo" ? "" : verdict.reason);
 if (reason) { assert.ok(verdict.status !== "listo"); assert.match(verdict.reason, reason); }
 if (verdict.status === "pendiente") assert.ok(verdict.waiting.trim(), "dice qué espera, para el avance en la TUI");
 // La espera nunca relaja Land: lo que no es «listo» tampoco lo acepta landReadiness.
 if (status !== "listo") assert.equal(landReadiness(r, f, risk(r)).ready, false);
});
test("clasificación de Land: un hallazgo ya registrado en el ledger no es nuevo", () => {
 const r = workflow(); assert.ok(r.lifecycle.status === "enabled");
 r.lifecycle = life.ingestLifecycleFinding(r.lifecycle, { id: "F1", provider: "github", externalId: "c1", operationId: "review1", subjectId: "subject", text: "Falta el caso 3", severity: "unknown", resolved: false, outdated: false, at });
 const f = typedFacts(); f.findings = [{ externalId: "c1", source: "comment", reviewer: "ada", body: "Falta el caso 3", commitSha: null, binding: "unbound", path: null, line: null, resolved: null, outdated: false }];
 assert.equal(landWaitVerdict(r, f, { blockedGrace: true }).status, "listo");
});
test("clasificación de Land: los nombres de los checks no rompen el texto", () => {
 const r = workflow(), f = typedFacts();
 f.checks = ["a`b", "c\nd", "e", "f", "g"].map((context, i) => ({ id: 200 + i, context, appId: 1, source: "check-run" as const, state: "failure" as const })); f.checkState = "failure";
 const verdict = landWaitVerdict(r, f, { blockedGrace: true }); assert.ok(verdict.status === "fallo");
 assert.equal(verdict.reason, "Fallaron los checks `ab`, `cd`, `e` y 2 más");
});

// Un motivo por condición, en vez del genérico «PR draft/cerrado, mergeability desconocida o no limpio».
for (const [label, change, reason] of [
 ["draft", (f: Facts) => { f.pull.draft = true; }, "El PR sigue en draft"],
 ["conflictos", (f: Facts) => { f.pull.mergeable_state = "dirty"; f.pull.mergeable = false; }, "El PR tiene conflictos con main"],
 ["mergeability sin calcular", (f: Facts) => { f.pull.mergeable = null; f.pull.mergeable_state = "unknown"; }, "GitHub todavía no calculó si se puede mergear"],
 // GitHub marca blocked mientras un check requerido corre: el motivo es el check, no el estado.
 ["check en curso", (f: Facts) => { f.checks[0]!.state = "pending"; f.checkState = "pending"; f.pull.mergeable_state = "blocked"; }, "GitHub todavía no terminó `cierre`"],
 ["check en rojo", (f: Facts) => { f.checks[0]!.state = "failure"; f.checkState = "failure"; f.pull.mergeable_state = "blocked"; }, "Falló el check `cierre`"],
 ["check requerido ausente", (f: Facts) => { f.checks = []; f.checkState = "unknown"; }, "GitHub todavía no empezó el check requerido `cierre`"],
 ["check de otra app", (f: Facts) => { f.checks[0]!.appId = 2; f.checkState = "unknown"; }, "GitHub todavía no empezó el check requerido `cierre`"],
 ["blocked con todo en verde", (f: Facts) => { f.pull.mergeable_state = "blocked"; }, "GitHub bloquea el merge con todo en verde (estado `blocked`): revisá las reglas de la rama main"],
] as const) test(`landReadiness dice qué falta: ${label}`, () => {
 const r = workflow(), f = typedFacts(); change(f);
 assert.deepEqual(landReadiness(r, f, risk(r)).reasons, [reason]);
});

// #119/#122: un comentario de OMI entre preparar Land y mergear cambiaba `updated_at` y `comments` del PR crudo guardado en
// los hechos: el hash no coincidía y el merge quedaba incierto. Los hechos guardan sólo lo que Land usa del PR.
test("el hash de los hechos Land no cambia si entre dos lecturas cambian updated_at, comments o el cuerpo del PR", async () => {
 let read = 0;
 const raw = () => ({ ...pull(), id: 9, title: "Feature", body: read > 1 ? "Cuerpo editado" : "Cuerpo", updated_at: `2026-01-0${read}T00:00:00Z`, comments: read, review_comments: read, pushed_at: at, labels: [], merged_at: null, merge_commit_sha: "e".repeat(40) });
 const runner = fakeRunner((_command, args) => {
  const endpoint = args.find(a => a.startsWith("repos/")); assert.ok(endpoint); const path = new URL(`https://api.github.com/${endpoint}`).pathname;
  let body: unknown;
  if (path === `/repos/${repo}`) body = { full_name: repo, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, permissions: { push: true, admin: false } };
  else if (path.endsWith("/pulls/42")) { read++; body = raw(); }
  else if (path.endsWith("/reviews")) body = facts().reviews;
  else if (path.endsWith("/comments") || path.endsWith("/statuses") || path.includes("/rules/branches/")) body = [];
  else if (path.endsWith("/check-runs")) body = { total_count: 1, check_runs: [{ id: 101, name: "cierre", head_sha: head, status: "completed", conclusion: "success", app: { id: 1 } }] };
  else if (path.endsWith("/branches/main/protection")) body = { url: `https://api.github.com/repos/${repo}/branches/main/protection`, required_status_checks: { strict: false, checks: [{ context: "cierre", app_id: 1 }], contexts: ["cierre"] }, required_pull_request_reviews: { required_approving_review_count: 1 } };
  else if (path.endsWith("/branches/main")) body = { name: "main", protected: true, commit: { sha: base } };
  else if (path.endsWith("/collaborators/ada/permission")) body = { user: { login: "ada" }, permission: "write" };
  else if (path.includes("/compare/")) body = { status: "ahead", ahead_by: 1, behind_by: 0 };
  else throw new Error(`Unknown fixture ${path}`);
  return { code: 0, stdout: `HTTP/2.0 200 Status\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}` };
 });
 const client = new GitHubReadClient({ repo, cwd: "/fixture", runner, delay: async () => {} }), r = workflow();
 const options = { signal: AbortSignal.timeout(5000), snapshot: async () => ({ root: "/fixture", branch: "feat/work", head, fingerprint: fp, clean: true }) };
 const first = await readGitHubLand(client, r, options), second = await readGitHubLand(client, r, options);
 assert.ok(first.status === "observed" && second.status === "observed");
 const a = landReadiness(r, first.facts, risk(r)), b = landReadiness(r, second.facts, risk(r));
 assert.equal(a.ready, true, a.reasons.join("; ")); assert.equal(a.hash, b.hash);
 assert.deepEqual(Object.keys(first.facts.pull).sort(), ["base", "draft", "head", "merge_commit_sha", "mergeable", "mergeable_state", "merged", "number", "state", "user"]);
 // El commit de prueba de GitHub se recalcula solo: no decide nada y no entra al hash.
 assert.equal(first.facts.pull.merge_commit_sha, null);
});
test("un estado guardado con el PR crudo en los hechos Land sigue parseando y valida su hash", () => {
 const r = workflow(), f = facts(); Object.assign(f.pull, { updated_at: at, comments: 3, body: "Cuerpo", pushed_at: at });
 const ready = prepareLand(r, f, risk(r), at); assert.ok(ready.lifecycle.status === "enabled");
 assert.equal(Reflect.get(ready.lifecycle.ready?.facts.pull ?? {}, "comments"), 3);
});

// #122: el arrastre lleva un diferido a cada HEAD nuevo. El atajo por diferidos reemplaza la aprobación de la review
// local/GHA que pidió cambios sobre ESTE HEAD; un diferido observado en otro no dice nada de la review actual.
// Ej.: diferido en la ronda 1, la review del HEAD nuevo sin aprobar → Land no listo.
test("#122: un diferido observado en un HEAD anterior no reemplaza la aprobación de la review local; uno del HEAD actual sí", () => {
 const old = { id: "old", repo, number: 42, branch: "feat/work", base: "main", headSha: "e".repeat(40), baseSha: base, contentHash: "e".repeat(64), mergedSha: null };
 const current = { id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: fp, mergedSha: null };
 for (const observedOn of ["old", "subject"] as const) {
  const r = workflow(); assert.ok(r.lifecycle.status === "enabled"); let s = r.lifecycle; s.approvals = [];
  if (observedOn === "old") {
   s = life.bindLifecycleSubject(s, old, { id: "adopt-old", source: "person", at });
   s = life.reserveLifecycleOperation(s, { id: "review0", key: "r0", kind: "review", subjectId: "old", targetId: null, correlationId: "review0", retryOf: null }, { id: "review0-decision", kind: "review", subjectId: "old", targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
   s = life.confirmLifecycleOperation(s, { operationId: "review0", correlationId: "review0", subjectId: "old", targetId: null, externalId: "review0", verifiedSubjectId: "old", outcome: "succeeded", at });
  }
  const operationId = observedOn === "old" ? "review0" : "review1";
  s = life.ingestLifecycleFinding(s, { id: "F0", provider: "local", externalId: "F0", operationId, subjectId: observedOn, text: "Renombrar la variable", severity: "low", resolved: false, outdated: false, at });
  const hash = s.ledger[0]!.observations[0]!.hash, deferred = { findingId: "F0", observationHash: hash, status: "deferred", evidenceIds: [], reason: "Al rendirse = seguir; queda anotado en el PR", at };
  if (observedOn === "old") { s = life.disposeLifecycleFinding(s, { ...deferred, subjectId: "old" }); s = life.bindLifecycleSubject(s, current, { id: "adopt", source: "person", at }); }
  s = life.disposeLifecycleFinding(s, { ...deferred, subjectId: "subject" }); r.lifecycle = s;
  const readiness = landReadiness(r, facts(), risk(r));
  assert.equal(readiness.ready, observedOn === "subject", `${observedOn}: ${readiness.reasons.join("; ")}`);
  if (observedOn === "old") assert.deepEqual(readiness.reasons, ["Lifecycle: review local/GHA actual no confirmada; no sustituye GitHub"]);
 }
});

// D: una Review local/GHA que sólo trae hallazgos low pide cambios, pero esos low quedan diferidos al ingerir y anotados en
// el PR: Land pasa su chequeo de review. Con un medium, Land sigue frenado por ese hallazgo pendiente.
test("D: una Review local con sólo hallazgos low pasa el chequeo de review de Land; con un medium, no", () => {
 for (const severities of [["low", "low"], ["low", "medium"]] as const) {
  const r = workflow(); assert.ok(r.lifecycle.status === "enabled"); r.lifecycle.approvals = [];
  r.lifecycle = recordLifecycleReview(r.lifecycle, { operationId: "review1", provider: "local", at, checks: [], approval: { reviewer: "fixture/reviewer", state: "changes-requested", externalId: "local:review1" },
   findings: severities.map((severity, index) => ({ externalId: `F${index}`, text: `Hallazgo ${index}`, severity, resolved: false, outdated: false })) });
  const readiness = landReadiness(r, typedFacts(), risk(r)), medium = severities.at(-1) === "medium";
  assert.equal(readiness.ready, !medium, `${severities.join("+")}: ${readiness.reasons.join("; ")}`);
  if (medium) assert.deepEqual(readiness.reasons, ["Lifecycle: hay hallazgos pendientes/humano/evidencia obsoleta"]);
 }
});

test("land.base aceptada limita el destino, incluso si el PR/sujeto anterior siguen siendo válidos", () => {
 const r = shipKnown(workflow("auto")); assert.ok(r.lifecycle.status === "enabled");
 const p = structuredClone(r.lifecycle.pins.at(-1)); assert.ok(p); p.accepted.block.land.base = "release"; p.accepted.blockHash = lifecycleHash(p.accepted.block); r.lifecycle = life.applyLifecyclePin(r.lifecycle, p);
 assert.equal(landReadiness(r, facts(), risk(r)).ready, false); assert.throws(() => prepareLand(r, facts(), risk(r), at));
});

test("COMMENTED o PENDING posterior no cancela CHANGES_REQUESTED del mismo HEAD", () => {
 for (const state of ["COMMENTED", "PENDING"]) {
  const r = shipKnown(workflow("auto")), f = facts(); f.protection.requiredReviewCount = 0; f.reviewerPermissions.push({ login: "bob", permission: "write" });
  f.reviews = [{ ...f.reviews[0]!, id: 200, user: { login: "bob" }, state: "CHANGES_REQUESTED" }, { ...f.reviews[0]!, id: 201, user: { login: "bob" }, state }];
  assert.equal(landReadiness(r, f, risk(r)).ready, false);
 }
});

// Review #118: los comentarios sueltos no frenan Land; para frenar se usa «Request changes». Vale de quien puede escribir
// en el repo, esté o no entre los revisores, y un push no lo retira: lo retira su APPROVED posterior o descartarlo.
test("#118: un CHANGES_REQUESTED de quien escribe y no revisa frena Land, también en un commit anterior; lo retira su aprobación o descartarlo", () => {
 const old = "d".repeat(40), mallory = (id: number, state: string, commit: string) => ({ id, user: { login: "mallory" }, state, commit_id: commit, submitted_at: at, body: state === "CHANGES_REQUESTED" ? "No mergear: rompe X" : "" });
 for (const [label, reviews, reason] of [
  ["sobre el HEAD", [mallory(200, "CHANGES_REQUESTED", head)], "bbbbbbb"],
  ["sobre un commit anterior: el push no lo retira", [mallory(200, "CHANGES_REQUESTED", old)], "ddddddd"],
  ["un comentario posterior no lo retira", [mallory(200, "CHANGES_REQUESTED", old), mallory(201, "COMMENTED", head)], "ddddddd"],
  ["su aprobación posterior lo retira", [mallory(200, "CHANGES_REQUESTED", old), mallory(201, "APPROVED", head)], null],
  ["descartado no frena", [mallory(200, "DISMISSED", old)], null],
 ] as const) {
  const r = shipKnown(workflow("auto")), f = facts(); f.reviews.push(...reviews); f.reviewerPermissions.push({ login: "mallory", permission: "write" });
  const readiness = landReadiness(r, f, risk(r));
  assert.equal(readiness.ready, reason === null, label);
  // El motivo dice de quién es y en qué commit, para saber qué descartar.
  if (reason) assert.deepEqual(readiness.reasons, [`Request changes de mallory sobre ${reason}: descartalo en GitHub o pedile que apruebe`], label);
 }
});

// Review #118: en GitHub, el «Request changes» de alguien sin escritura (de paso por un repo público) no bloquea el merge.
for (const permission of ["read", "triage", "none", null]) test(`#118: el CHANGES_REQUESTED de quien tiene permiso ${permission ?? "desconocido"} no frena Land`, () => {
 for (const commit of [head, "d".repeat(40)]) {
  const r = shipKnown(workflow("auto")), f = facts();
  f.reviews.push({ id: 200, user: { login: "mallory" }, state: "CHANGES_REQUESTED", commit_id: commit, submitted_at: at, body: "No mergear: rompe X" });
  if (permission) f.reviewerPermissions.push({ login: "mallory", permission });
  const readiness = landReadiness(r, f, risk(r));
  assert.equal(readiness.ready, true, readiness.reasons.join("; "));
 }
});

test("#118: con dos Request changes, el motivo nombra a cada persona y su commit", () => {
 const r = shipKnown(workflow("auto")), f = facts();
 f.reviews.push({ id: 200, user: { login: "Mallory" }, state: "CHANGES_REQUESTED", commit_id: "d".repeat(40), submitted_at: at, body: "" }, { id: 201, user: { login: "bob" }, state: "CHANGES_REQUESTED", commit_id: head, submitted_at: at, body: "" });
 f.reviewerPermissions.push({ login: "Mallory", permission: "maintain" }, { login: "bob", permission: "admin" });
 assert.deepEqual(landReadiness(r, f, risk(r)).reasons, ["Request changes de Mallory sobre ddddddd, de bob sobre bbbbbbb: descartalos en GitHub o pediles que aprueben"]);
});

test("auto exige Ship conocido y riesgo de host verificable, no etiqueta del modelo", () => {
 let r = workflow("auto"); assert.equal(landReadiness(r, facts(), risk(r)).auto, false);
 r = shipKnown(r); assert.equal(landReadiness(r, facts(), risk(r)).auto, true);
 assert.equal(landReadiness(r, facts(), { ...risk(r), source: "model" }).auto, false);
 // #115: el testigo se firma con la política vigente; sin firma, o firmado con otra, el merge pide el sí.
 const { authorityHash: _signed, ...unsigned } = risk(r);
 assert.equal(landReadiness(r, facts(), unsigned).auto, false);
 assert.equal(landReadiness(r, facts(), { ...risk(r), authorityHash: "e".repeat(64) }).auto, false);
 assert.equal(landReadiness(r, facts(), { ...risk(r), risk: "high" }).ready, false);
 // Sin regla fija por repo (#115): omi-code mergea solo con la misma configuración que cualquier otro.
 const own = shipKnown(workflow("auto", "chichex/omi-code")); assert.equal(landReadiness(own, facts("chichex/omi-code"), risk(own)).auto, true);
});

function reserved(repository = repo, source: "person" | "policy" = "person") {
 const original = shipKnown(workflow(source === "policy" ? "auto" : "ask", repository));
 let r = prepareLand(original, facts(repository), risk(original), at); assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") throw new Error("Fixture no habilitada");
 const ready = r.lifecycle.ready; assert.ok(ready);
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "land1", key: "land1", kind: "land", subjectId: "subject", targetId: null, correlationId: "land1", retryOf: null }, { id: "land-decision", kind: "land", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source, effectHash: ready.hash, at }, "process", at); return r;
}
function ports(r: ReturnType<typeof reserved>, lost = false) {
 let merged = false, claims = 0;
 const runner = fakeRunner(() => { merged = true; if (lost) throw new Error("Response lost"); return { code: 0, stdout: JSON.stringify({ merged: true, sha: merge, message: "merged" }) }; });
 return { runner, signal: AbortSignal.timeout(5000), beforeLand: async () => {}, readFacts: async () => facts(r.lifecycle.status === "enabled" ? r.lifecycle.root.repo : repo),
  readPull: async () => ({ ...pull(r.lifecycle.status === "enabled" ? r.lifecycle.root.repo : repo), state: merged ? "closed" : "open", merged, merge_commit_sha: merged ? merge : null }),
  recordRequest: async (request: unknown) => { assert.equal(claims, 0); claims++; }, claims: () => claims,
 };
}
for (const lost of [false, true]) test(`merge acotado al PR/SHA se confirma por lectura, lost=${lost}`, async () => {
 const r = reserved(), p = ports(r, lost), result = await landPullRequest(r, "land1", p); assert.equal(result.status, "merged"); assert.equal(p.runner.commands.length, 1); assert.equal(p.claims(), 1);
 const c = p.runner.commands[0]; assert.ok(c); assert.equal(c.command, "gh"); assert.ok(c.args.includes("PUT")); assert.ok(c.args.includes(`sha=${head}`)); assert.ok(c.args.includes("merge_method=squash")); assert.ok(!c.args.some(a => /admin|force|delete-branch|--auto/.test(a)));
});

test("sin permiso vivo o con facts cambiados durante confirmación no hay mutación", async () => {
 for (const problem of ["gate", "head", "rules"]) {
  const r = reserved(), p = ports(r); let reads = 0;
  if (problem === "gate") p.beforeLand = async () => { throw new Error("No autorizado/KB pendiente"); };
  p.readFacts = async () => { const f = facts(); if (reads++ > 0) { if (problem === "head") f.headSha = "d".repeat(40); if (problem === "rules") f.protection.requiredReviewCount = 2; } return f; };
  await assert.rejects(landPullRequest(r, "land1", p)); assert.equal(p.runner.commands.length, 0); assert.equal(p.claims(), 0);
 }
 // omi-code no tiene regla fija (#115): una decisión de política con auto-Land válido mergea como en cualquier repo.
 const own = reserved("chichex/omi-code", "policy"), p = ports(own); assert.equal((await landPullRequest(own, "land1", p)).status, "merged"); assert.equal(p.runner.commands.length, 1);
});

test("lecturas reales Land por transporte fake verifican autor/permisos/base/local y no piden reviewers inventados", async () => {
 let wrongPermission = false;
 const runner = fakeRunner((_command, args) => {
  const endpoint = args.find(a => a.startsWith("repos/")); assert.ok(endpoint); const path = new URL(`https://api.github.com/${endpoint}`).pathname;
  let body: unknown, status = 200;
  if (path === `/repos/${repo}`) body = { full_name: repo, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, permissions: { push: true, admin: false } };
  else if (path.endsWith("/pulls/42")) body = pull();
  else if (path.endsWith("/reviews")) body = facts().reviews;
  else if (path.endsWith("/comments") || path.endsWith("/statuses") || path.includes("/rules/branches/")) body = [];
  else if (path.endsWith("/check-runs")) body = { total_count: 1, check_runs: [{ id: 101, name: "cierre", head_sha: head, status: "completed", conclusion: "success", app: { id: 1 } }] };
  else if (path.endsWith("/branches/main/protection")) body = { url: `https://api.github.com/repos/${repo}/branches/main/protection`, required_pull_request_reviews: { required_approving_review_count: 1 } };
  else if (path.endsWith("/branches/main")) body = { name: "main", protected: true, commit: { sha: base } };
  else if (path.endsWith("/collaborators/ada/permission")) body = { user: { login: "ada" }, permission: wrongPermission ? "read" : "write" };
  else if (path.includes("/compare/")) body = { status: "ahead", ahead_by: 1, behind_by: 0 };
  else throw new Error(`Unknown fixture ${path}`);
  return { code: status === 200 ? 0 : 1, stdout: `HTTP/2.0 ${status} Status\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}` };
 });
 const client = new GitHubReadClient({ repo, cwd: "/fixture", runner, delay: async () => {} }); const r = workflow();
 const options = { signal: AbortSignal.timeout(5000), snapshot: async () => ({ root: "/fixture", branch: "feat/work", head, fingerprint: fp, clean: true }) };
 const result = await readGitHubLand(client, r, options); assert.equal(result.status, "observed"); assert.ok(result.status === "observed"); assert.equal(landReadiness(r, result.facts, risk(r)).ready, true);
 wrongPermission = true; const invalid = await readGitHubLand(client, r, options); assert.ok(invalid.status === "observed"); assert.equal(landReadiness(r, invalid.facts, risk(r)).ready, false);
 assert.ok(runner.commands.every(c => c.args[c.args.indexOf("--method") + 1] === "GET"));
});

// Main avanza: GitHub mueve la punta de main con cada merge ajeno y no toca `pull.base.sha` del PR. Land ata sus hechos a la
// base del PR y usa la punta real sólo para saber si el PR está atrás (strict). Ej.: base del PR `aaa…`, main en `999…`.
const tip = "9".repeat(40);
/** GitHub falso de Land. `main`: punta de la rama base; `pullBase`: lo que el PR dice de su base; `fail`: HTTP por endpoint. */
function landGitHub(options: { main?: string; pullBase?: string; strict?: boolean; rewritten?: boolean; fail?: (path: string) => number | undefined } = {}) {
 const compared: string[] = [];
 const runner = fakeRunner((_command, args) => {
  const endpoint = args.find(a => a.startsWith("repos/")); assert.ok(endpoint); const path = new URL(`https://api.github.com/${endpoint}`).pathname;
  const failed = options.fail?.(path); if (failed) return { code: 1, stdout: `HTTP/2.0 ${failed} Status\r\nContent-Type: application/json\r\n\r\n{"message":"API rate limit exceeded"}` };
  let body: unknown;
  if (path === `/repos/${repo}`) body = { full_name: repo, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, permissions: { push: true, admin: false } };
  else if (path.endsWith("/pulls/42")) body = { ...pull(), base: { ...pull().base, sha: options.pullBase ?? base } };
  else if (path.endsWith("/reviews")) body = facts().reviews;
  else if (path.endsWith("/comments") || path.endsWith("/statuses") || path.includes("/rules/branches/")) body = [];
  else if (path.endsWith("/check-runs")) body = { total_count: 1, check_runs: [{ id: 101, name: "cierre", head_sha: head, status: "completed", conclusion: "success", app: { id: 1 } }] };
  else if (path.endsWith("/branches/main/protection")) body = { url: `https://api.github.com/repos/${repo}/branches/main/protection`, required_status_checks: { strict: options.strict ?? false, checks: [{ context: "cierre", app_id: 1 }], contexts: ["cierre"] }, required_pull_request_reviews: { required_approving_review_count: 1 } };
  else if (path.endsWith("/branches/main")) body = { name: "main", protected: true, commit: { sha: options.main ?? base } };
  else if (path.endsWith("/collaborators/ada/permission")) body = { user: { login: "ada" }, permission: "write" };
  // El PR sale de `base`: comparado con otra punta de main, está atrás.
  // `rewritten`: main se reescribió y su punta ya no contiene la base del PR.
  else if (path.includes("/compare/")) { compared.push(path.split("/compare/")[1]!); body = path.includes(`/compare/${base}...`) && !(options.rewritten && !path.endsWith(`...${head}`)) ? { status: "ahead", ahead_by: 1, behind_by: 0 } : { status: "diverged", ahead_by: 1, behind_by: 2 }; }
  else throw new Error(`Unknown fixture ${path}`);
  return { code: 0, stdout: `HTTP/2.0 200 Status\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}` };
 });
 return { client: new GitHubReadClient({ repo, cwd: "/fixture", runner, delay: async () => {} }), compared };
}
const clean = { root: "/fixture", branch: "feat/work", head, fingerprint: fp, clean: true };
const landOptions = (snapshot: () => Promise<typeof clean> = async () => clean) => ({ signal: AbortSignal.timeout(5000), snapshot });

test("main sin mover: los hechos Land son los de antes, campo por campo, y la comparación es contra la base del PR", async () => {
 const { client, compared } = landGitHub(), r = workflow();
 const result = await readGitHubLand(client, r, landOptions()); assert.ok(result.status === "observed");
 assert.deepEqual(compared, [`${base}...${head}`]);
 const expected = { ...facts(), reviews: facts().reviews.map(review => ({ ...review })), checks: [{ id: 101, context: "cierre", appId: 1, source: "check-run", state: "success" }],
  protection: { status: "known", requiredChecks: [{ context: "cierre", appId: 1 }], requiredReviewCount: 1, constraints: [], allowedMethods: ["squash", "merge", "rebase"], actorCanPush: true } };
 assert.deepEqual(result.facts, expected);
 assert.equal(landReadiness(r, result.facts, risk(r)).ready, true);
});

for (const strict of [false, true]) test(`main avanzó y strict=${strict}: los hechos siguen atados a la base del PR; la punta real sólo decide si está atrás`, async () => {
 const { client, compared } = landGitHub({ main: tip, strict }), r = workflow();
 const result = await readGitHubLand(client, r, landOptions()); assert.ok(result.status === "observed", result.status === "unknown" ? result.reason : "");
 assert.deepEqual(compared, [`${base}...${tip}`, `${tip}...${head}`], "la punta contiene la base del PR y se compara con el HEAD");
 assert.equal(result.facts.baseSha, base); assert.equal(result.facts.pull.base.sha, base); assert.equal(result.facts.baseUpToDate, false);
 const readiness = landReadiness(r, result.facts, risk(r)), verdict = landWaitVerdict(r, result.facts, { blockedGrace: true });
 if (!strict) { assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(verdict.status, "listo"); return; }
 assert.equal(readiness.ready, false); assert.deepEqual(readiness.reasons, ["El PR está atrás de main: actualizá la rama con main"]);
 assert.deepEqual(verdict, { status: "fallo", reason: "El PR está atrás de main: actualizá la rama con main" }, "esperar no lo arregla");
});

// Que el PR cambió fuera de OMI se dice con un dato aparte (`changed`), no con el texto: esperar o releer no lo arregla.
// Ej.: la base del PR pasó a 999…, o main se reescribió y su punta ya no contiene la base del PR (un squash metería
// cambios que la Review no vio).
for (const [label, options, changed] of [
 ["la base del PR cambió sin un push de OMI", { main: tip, pullBase: tip }, `base ${tip.slice(0, 12)}, OMI espera ${base.slice(0, 12)}`],
 ["main se reescribió: su punta no contiene la base del PR", { main: tip, rewritten: true }, `main se reescribió: su punta ${tip.slice(0, 12)} ya no contiene la base del PR ${base.slice(0, 12)}`],
] as const) test(`Land lee que el PR cambió fuera de OMI: ${label}`, async () => {
 const result = await readGitHubLand(landGitHub(options).client, workflow(), landOptions());
 assert.ok(result.status === "unknown"); assert.equal(result.changed, changed);
});
test("una lectura que falla por la red no dice que el PR cambió", async () => {
 const result = await readGitHubLand(landGitHub({ fail: path => path.includes("/compare/") ? 502 : undefined }).client, workflow(), landOptions());
 assert.ok(result.status === "unknown"); assert.equal(result.changed, undefined);
});

// Lo que la persona lee cuando Land no pudo leer: la causa, corta, sin rutas absolutas ni tokens.
for (const [label, setup, cause] of [
 ["la base del PR cambió sin un push de OMI", () => ({ github: landGitHub({ main: tip, pullBase: tip }) }), /Cambió la identidad\/HEAD\/base del PR/],
 ["GitHub limita la API", () => ({ github: landGitHub({ fail: path => path.includes("/compare/") ? 403 : undefined }) }), /GitHub respondió HTTP 403/],
 ["GitHub falla al leer las reviews", () => ({ github: landGitHub({ fail: path => path.endsWith("/reviews") ? 404 : undefined }) }), /HTTP 404/],
 ["el checkout tiene cambios sin commitear", () => ({ github: landGitHub(), snapshot: async () => ({ ...clean, clean: false }) }), /el checkout tiene cambios sin commitear/],
 ["el checkout está en otro HEAD", () => ({ github: landGitHub(), snapshot: async () => ({ ...clean, head: "d".repeat(40) }) }), /el checkout no está en el HEAD adoptado del PR/],
] as const) test(`Lectura Land incompleta dice la causa: ${label}`, async () => {
 const { github, snapshot } = setup() as { github: ReturnType<typeof landGitHub>; snapshot?: () => Promise<typeof clean> };
 const result = await readGitHubLand(github.client, workflow(), landOptions(snapshot)); assert.ok(result.status === "unknown");
 assert.match(result.reason, /^Lectura Land incompleta: /); assert.match(result.reason, cause);
});
test("Lectura Land incompleta: la causa no lleva rutas absolutas, tokens ni controles, y es corta", async () => {
 const secret = `ENOENT: no such file or directory, realpath '/home/ada/proyecto/.git' ghp_${"x".repeat(36)} github_pat_${"y".repeat(40)} C:\\Users\\ada\\repo\u001b[31m ${"palabra ".repeat(80)}`;
 const result = await readGitHubLand(landGitHub().client, workflow(), landOptions(async () => { throw new Error(secret); }));
 assert.ok(result.status === "unknown");
 assert.match(result.reason, /^Lectura Land incompleta: ENOENT: no such file or directory, realpath/);
 for (const leak of ["/home/ada", "ghp_", "github_pat_", "C:\\Users", "\u001b"]) assert.ok(!result.reason.includes(leak), `sin ${JSON.stringify(leak)}: ${result.reason}`);
 assert.ok(result.reason.length < 400, `corta: ${result.reason.length}`);
});
// Credenciales con otra forma: el valor entero sale, con `-` y `_`. Un SHA de commit sin `token`/`Bearer` delante queda:
// los mensajes los citan. Ej.: «GITHUB_TOKEN=abc123» → «GITHUB_TOKEN=<token>»; «HEAD 0123…» sigue igual.
const sha40 = "0123456789abcdef0123456789abcdef01234567";
for (const [message, leaks, kept] of [
 ["falló con Bearer abc123def456-ghi_789 al leer", ["abc123def456", "ghi_789"], ["falló con Bearer", "al leer"]],
 ["Authorization: Basic dXNlcjpwYXNzd29yZA== rechazado", ["dXNlcjpwYXNzd29yZA"], ["Authorization", "rechazado"]],
 ["Authorization: bearer s3cr3t-valor", ["s3cr3t-valor", "s3cr3t"], ["Authorization"]],
 ["env GITHUB_TOKEN=abc123 sin permiso", ["abc123"], ["GITHUB_TOKEN", "sin permiso"]],
 ["GH_TOKEN=gho-mitad_otra corta", ["gho-mitad", "mitad_otra", "otra"], ["GH_TOKEN", "corta"]],
 ["MY_SECRET=hunter2 API_KEY=k3y-v4l DB_PASSWORD=p4ss_w0rd listo", ["hunter2", "k3y-v4l", "v4l", "p4ss_w0rd", "w0rd"], ["MY_SECRET", "API_KEY", "DB_PASSWORD", "listo"]],
 [`remote: token ${sha40} inválido`, [sha40], ["remote: token", "inválido"]],
 ["clave ghp_aaaa-bbbb y github_pat_cccc-dddd_eeee fin", ["aaaa", "bbbb", "cccc", "dddd", "eeee", "ghp_", "github_pat_"], ["clave", "fin"]],
 [`el HEAD ${sha40} no es el adoptado`, [], [`el HEAD ${sha40} no es el adoptado`]],
 [`compare/${sha40}...${"b".repeat(40)} sin token`, [], [`compare/${sha40}...${"b".repeat(40)}`, "sin token"]],
] as const) test(`Lectura Land incompleta sanea credenciales: ${message.slice(0, 40)}`, async () => {
 const result = await readGitHubLand(landGitHub().client, workflow(), landOptions(async () => { throw new Error(message); }));
 assert.ok(result.status === "unknown");
 for (const leak of leaks) assert.ok(!result.reason.includes(leak), `sin ${JSON.stringify(leak)}: ${result.reason}`);
 for (const text of kept) assert.ok(result.reason.includes(text), `con ${JSON.stringify(text)}: ${result.reason}`);
});

test("claim Land bajo CAS es exclusivo y reload no reemite el PUT ni cambia cuerpo del PR", async t => {
 const directory = await realpath(await mkdtemp(join(tmpdir(), "omi-land-claim-"))); t.after(() => rm(directory, { recursive: true, force: true })); await mkdir(join(directory, ".git"));
 const r = reserved(); r.checkout = { ...r.checkout, root: directory, commonDir: join(directory, ".git") }; r.revision = 0; await updateWorkflow(r.checkout, 42, undefined, () => r);
 const { recordRequest: _record, ...p } = ports(r, true); const deps = { ...p, workflowStore: { checkout: r.checkout, issue: 42, operationId: "land1" } };
 assert.equal((await landPullRequest(r, "land1", deps)).status, "merged"); await assert.rejects(landPullRequest(r, "land1", deps)); assert.equal(p.runner.commands.length, 1);
 const reloaded = await readWorkflow(r.checkout, 42); assert.ok(reloaded?.lifecycle.status === "enabled"); assert.ok(reloaded.lifecycle.operations.find(o => o.id === "land1")?.landRequest); assert.deepEqual(reloaded.publication, r.publication);
});

test("Land pending del mismo PR no se evade adoptando otro snapshot/base", () => {
 const r = reserved(); assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") return;
 r.lifecycle = life.bindLifecycleSubject(r.lifecycle, { id: "changed-base", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: "d".repeat(40), contentHash: fp, mergedSha: null }, { id: "new-adoption", source: "person", at });
 assert.throws(() => life.reserveLifecycleOperation(r.lifecycle, { id: "land2", key: "land2", kind: "land", subjectId: "changed-base", targetId: null, correlationId: "land2", retryOf: null }, { id: "land2-decision", kind: "land", subjectId: "changed-base", targetId: null, source: "person", configHash: r.lifecycle.status === "enabled" ? r.lifecycle.pinHash : "", at }, "process", at));
});

test("draft→ready se reserva/autoriza aparte y nunca ejecuta ni autoriza merge", async () => {
 const r = workflow(); assert.ok(r.lifecycle.status === "enabled");
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "ready1", key: "ready1", kind: "ready", subjectId: "subject", targetId: null, correlationId: "ready1", retryOf: null }, { id: "ready-decision", kind: "ready", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source: "person", at }, "process", at);
 let draft = true, claims = 0; const runner = fakeRunner(() => { draft = false; return { code: 0 }; });
 const result = await markDraftReady(r, "ready1", { runner, signal: AbortSignal.timeout(5000), beforeReady: async () => {}, readPull: async () => ({ ...pull(), draft }), recordRequest: async () => { claims++; } });
 assert.equal(result.status, "ready"); assert.equal(claims, 1); assert.equal(runner.commands.length, 1); assert.deepEqual(runner.commands[0]?.args, ["pr", "ready", "42", "--repo", repo]); assert.equal(r.phase, "review"); assert.ok(r.lifecycle.status === "enabled"); assert.equal(r.lifecycle.operations.some(o => o.kind === "land"), false);
});

test("merge externo observado es Land hecho, no entrega, sin reabrir ni mutar PR", () => {
 const r = workflow(), observed = { ...pull(), state: "closed", merged: true, merge_commit_sha: merge };
 const next = acceptObservedMerge(r, observed, { source: "external", at }); assert.equal(next.phase, "ship"); assert.equal(next.lifecycle.status, "enabled"); if (next.lifecycle.status !== "enabled") return;
 assert.equal(next.lifecycle.stage, "ship"); const current = next.lifecycle.currentSubject; assert.equal(next.lifecycle.subjects.find(s => s.id === current)?.mergedSha, merge); assert.notEqual(next.status, "complete"); assert.deepEqual(next.publication, r.publication); assert.equal(next.lifecycle.budget.attemptsUsed, r.lifecycle.status === "enabled" ? r.lifecycle.budget.attemptsUsed : -1);
 assert.throws(() => acceptObservedMerge(r, { ...observed, head: { ...observed.head, sha: "d".repeat(40) } }, { source: "external", at }));
});

// Seguridad en riesgo alto: sin pass sobre el contenido que se mergea, Land sigue listo pero el merge pide el sí.
const SECURITY_HOLD = "Seguridad sin veredicto en un cambio de riesgo alto: el merge pide tu sí";
function highRisk(r: WorkflowV2, security: Review[]): WorkflowV2 {
 assert.ok(r.recipe && r.approval && r.lifecycle.status === "enabled");
 r.recipe = { ...r.recipe, classification: { ...r.recipe.classification, risk: "high" }, lenses: ["compliance", "security"] }; r.approval = { ...r.approval, recipeHash: recipeApprovalHash(r) };
 const p = structuredClone(r.lifecycle.pins.at(-1)); assert.ok(p); p.accepted.block.land.maxRisk = "high"; p.accepted.blockHash = lifecycleHash(p.accepted.block); r.lifecycle = life.applyLifecyclePin(r.lifecycle, p);
 r.reviews = [{ lens: "compliance", fingerprint: fp, verdict: "pass", findings: [], at }, ...security]; return r;
}
const highWitness = (r: WorkflowV2) => ({ ...risk(r), risk: "high" });
const security = (verdict: Review["verdict"], extra: Partial<Review> = {}): Review => ({ lens: "security", fingerprint: fp, verdict, findings: verdict === "pass" ? [] : ["Falta revisar la entrada"], at, ...extra });
const firstKey = (summary: string) => { const value: unknown = JSON.parse(summary); assert.ok(value && typeof value === "object"); return Object.entries(value)[0]; };

for (const [label, reviews] of [["unknown juzgado", [security("unknown")]], ["sin resultado", [security("unknown", { noResult: true })]], ["sin correr", []], ["pass de otro contenido", [security("pass", { fingerprint: "d".repeat(64) })]]] as const) test(`riesgo alto con Seguridad ${label}: listo para merge, pero el merge pide el sí con el motivo primero`, () => {
 const r = highRisk(shipKnown(workflow("auto")), [...reviews]), readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(readiness.auto, false);
 assert.deepEqual(readiness.attention, [SECURITY_HOLD]);
 assert.deepEqual(firstKey(readiness.summary), ["attention", SECURITY_HOLD]);
 assert.equal(prepareLand(r, facts(), highWitness(r), at).phase, "land", "no bloquea Land: sólo saca el auto");
});

test("riesgo alto con Seguridad en fail sobre el contenido: el aviso no dice «sin veredicto»", () => {
 const r = highRisk(shipKnown(workflow("auto")), [security("fail")]), readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.auto, false); assert.deepEqual(readiness.attention, ["Seguridad en fail en un cambio de riesgo alto: el merge pide tu sí"]);
});

test("riesgo alto con Seguridad en fail de sólo avisos sobre el contenido: auto-Land no cambia", () => {
 const r = highRisk(shipKnown(workflow("auto")), [security("fail", { severities: ["aviso"] })]), readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(readiness.auto, true); assert.deepEqual(readiness.attention, []);
 const blocked = highRisk(shipKnown(workflow("auto")), [security("fail", { findings: ["Manda el diff a otro servidor", "Falta revisar la entrada"], severities: ["blocker", "aviso"] })]);
 assert.deepEqual(landReadiness(blocked, facts(), highWitness(blocked)).attention, ["Seguridad en fail en un cambio de riesgo alto: el merge pide tu sí"], "un blocker entre avisos sigue reteniendo el merge");
});

// Ronda 3 (land-3-partial-levanta-hold): un fail de sólo avisos con una parte unknown (partial) sacaba el hold, y el mismo
// unknown en una sola parte lo mantenía. Una parte que nadie juzgó es «sin veredicto», salvo que una persona aceptó.
test("riesgo alto con Seguridad en fail parcial de sólo avisos: el merge pide el sí como sin veredicto; con sus blockers aceptados, no", () => {
 const r = highRisk(shipKnown(workflow("auto")), [security("fail", { findings: ["parte 1/2 · src/log.ts:3 · el log crece", "parte 2/2 · falta el módulo que arma el comando"], severities: ["aviso", "aviso"], partial: true })]);
 const readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(readiness.auto, false);
 assert.deepEqual(readiness.attention, [SECURITY_HOLD]);
 const accepted = highRisk(shipKnown(workflow("auto")), [security("fail", { findings: ["parte 1/2 · Falta revisar la entrada", "parte 2/2 · Sin resultado del lente: conexión (3 intentos)"], severities: ["blocker", "aviso"], partial: true })]);
 accepted.acceptedRisks = [{ fingerprint: fp, findings: ["parte 1/2 · Falta revisar la entrada"], reason: "La persona vio que era parcial", at }];
 assert.deepEqual(landReadiness(accepted, facts(), highWitness(accepted)).attention, [], "la persona aceptó con la revisión parcial a la vista");
 accepted.acceptedRisks = [];
 assert.deepEqual(landReadiness(accepted, facts(), highWitness(accepted)).attention, ["Seguridad en fail en un cambio de riesgo alto: el merge pide tu sí"], "con un blocker sin aceptar dice «en fail»");
});

test("riesgo alto con Seguridad en fail aceptada por una persona sobre el contenido: sin hold y auto-Land no cambia; aceptada sobre otro contenido, el hold sigue", () => {
 const risk = (fingerprint: string) => [{ fingerprint, findings: ["Falta revisar la entrada"], reason: "Preexistente en main", at }];
 const r = highRisk(shipKnown(workflow("auto")), [security("fail")]); r.acceptedRisks = risk(fp);
 const readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(readiness.auto, true); assert.deepEqual(readiness.attention, []);
 const other = highRisk(shipKnown(workflow("auto")), [security("fail")]); other.acceptedRisks = risk("d".repeat(64));
 const held = landReadiness(other, facts(), highWitness(other));
 assert.equal(held.auto, false); assert.deepEqual(held.attention, ["Seguridad en fail en un cambio de riesgo alto: el merge pide tu sí"]);
});

test("riesgo alto con Seguridad pass sobre el contenido: auto-Land no cambia", () => {
 const r = highRisk(shipKnown(workflow("auto")), [security("pass")]), readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.ready, true, readiness.reasons.join("; ")); assert.equal(readiness.auto, true); assert.deepEqual(readiness.attention, []);
 assert.notEqual(firstKey(readiness.summary)?.[0], "attention"); assert.doesNotMatch(readiness.summary, /Seguridad sin veredicto/);
});

test("riesgo bajo con Seguridad unknown o sin correr: auto-Land no cambia", () => {
 for (const reviews of [[security("unknown")], [security("unknown", { noResult: true })], []]) {
  const r = shipKnown(workflow("auto")); r.reviews = reviews; const readiness = landReadiness(r, facts(), risk(r));
  assert.equal(readiness.auto, true); assert.deepEqual(readiness.attention, []);
 }
});

test("riesgo alto con Seguridad sin pass: una decisión por política no mergea", async () => {
 const original = highRisk(shipKnown(workflow("auto")), [security("unknown", { noResult: true })]);
 const r = prepareLand(original, facts(), highWitness(original), at); assert.ok(r.lifecycle.status === "enabled" && r.lifecycle.ready);
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "land1", key: "land1", kind: "land", subjectId: "subject", targetId: null, correlationId: "land1", retryOf: null }, { id: "land-decision", kind: "land", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source: "policy", effectHash: r.lifecycle.ready.hash, at }, "process", at);
 const p = ports(r); await assert.rejects(landPullRequest(r, "land1", p), /auto-Land no habilitado/); assert.equal(p.runner.commands.length, 0); assert.equal(p.claims(), 0);
});

// Riesgo pendiente de #100: la convergencia baja a aviso un blocker «otro» en un archivo sin cambios, y la lista SECRET no
// reconoce todo secreto (una URL con clave, un PIN). Lo que el host bajó sin una persona retiene el merge en cualquier riesgo.
const DOWNGRADED = `${SECURITY_DOWNGRADED} · src/db.ts:12 · arma la URL postgres://admin:hunter2@prod y la loguea`;
const DOWNGRADED_HOLD = "Seguridad bajó a aviso 1 blocker en este pedido porque su archivo no había cambiado (src/db.ts): el merge pide tu sí";
const downgraded = (findings = [DOWNGRADED]) => security("fail", { findings, severities: findings.map(() => "aviso" as const) });
const lowRisk = (reviews: Review[]) => { const r = shipKnown(workflow("auto")); r.reviews = reviews; return r; };
test("lo que el host bajó a aviso retiene el merge en riesgo alto y bajo, con el motivo primero", () => {
 const high = highRisk(shipKnown(workflow("auto")), [downgraded()]), held = landReadiness(high, facts(), highWitness(high));
 assert.equal(held.ready, true, held.reasons.join("; ")); assert.equal(held.auto, false);
 assert.deepEqual(held.attention, [DOWNGRADED_HOLD]); assert.deepEqual(firstKey(held.summary), ["attention", DOWNGRADED_HOLD]);
 for (const findings of [[DOWNGRADED], [`parte 2/2 · ${DOWNGRADED}`]]) {
  const r = lowRisk([downgraded(findings)]), readiness = landReadiness(r, facts(), risk(r));
  assert.equal(readiness.auto, false, findings[0]); assert.deepEqual(readiness.attention, [DOWNGRADED_HOLD], findings[0]);
 }
 const many = lowRisk([downgraded([DOWNGRADED, `${SECURITY_DOWNGRADED} · src/pay.ts:8 · manda el PIN de la tarjeta al log`])]);
 assert.deepEqual(landReadiness(many, facts(), risk(many)).attention, ["Seguridad bajó a aviso 2 blockers en este pedido porque su archivo no había cambiado (src/db.ts, src/pay.ts): el merge pide tu sí"]);
 // Review 1 de Sonnet: el lente repite el mismo hallazgo en cada revisión y el host lo vuelve a bajar; es uno solo.
 const repeated = lowRisk([downgraded(), { ...downgraded(), fingerprint: "d".repeat(64) }, downgraded([`parte 1/2 · ${DOWNGRADED}`])]);
 assert.deepEqual(landReadiness(repeated, facts(), risk(repeated)).attention, [DOWNGRADED_HOLD]);
});
test("un aviso común o un riesgo aceptado que se repite no retienen el merge: lo vio una persona o nunca fue blocker", () => {
 for (const finding of ["src/log.ts:3 · el log crece", `${SECURITY_ACCEPTED_REPEAT} · src/db.ts:12 · arma la URL y la loguea`]) {
  const r = lowRisk([downgraded([finding])]), readiness = landReadiness(r, facts(), risk(r));
  assert.equal(readiness.auto, true, finding); assert.deepEqual(readiness.attention, [], finding);
 }
});
// Revisión adversarial (hold-riesgo-alto-tapa-lo-bajado): en riesgo alto, el motivo de riesgo alto tapaba al de lo bajado
// y el diálogo de Land no nombraba sus archivos. Van los dos, cada uno en su párrafo.
test("en riesgo alto, el diálogo de Land muestra el motivo de riesgo alto y también lo bajado a aviso", () => {
 const r = highRisk(shipKnown(workflow("auto")), [{ ...downgraded(), fingerprint: "d".repeat(64) }, security("unknown", { noResult: true })]), readiness = landReadiness(r, facts(), highWitness(r));
 assert.equal(readiness.auto, false); assert.deepEqual(readiness.attention, [SECURITY_HOLD, DOWNGRADED_HOLD]);
 assert.deepEqual(firstKey(readiness.summary), ["attention", `${SECURITY_HOLD}. ${DOWNGRADED_HOLD}`]);
});
test("lo bajado en un intento archivado del mismo pedido retiene el merge; el de otro pedido no", () => {
 const r = lowRisk([]); r.attempts = [{ sourceHash: r.source.hash, round: 1, reason: "retry", at, evidence: [], reviews: [downgraded()] }];
 assert.deepEqual(landReadiness(r, facts(), risk(r)).attention, [DOWNGRADED_HOLD]);
 r.attempts = [{ sourceHash: "x".repeat(64), round: 1, reason: "retry", at, evidence: [], reviews: [downgraded()] }];
 assert.equal(landReadiness(r, facts(), risk(r)).auto, true);
});
test("con algo bajado a aviso, una decisión por política no mergea", async () => {
 const original = lowRisk([downgraded()]);
 const r = prepareLand(original, facts(), risk(original), at); assert.ok(r.lifecycle.status === "enabled" && r.lifecycle.ready);
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "land1", key: "land1", kind: "land", subjectId: "subject", targetId: null, correlationId: "land1", retryOf: null }, { id: "land-decision", kind: "land", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source: "policy", effectHash: r.lifecycle.ready.hash, at }, "process", at);
 const p = ports(r); await assert.rejects(landPullRequest(r, "land1", p), /auto-Land no habilitado/); assert.equal(p.runner.commands.length, 0); assert.equal(p.claims(), 0);
});

// Hueco b: un Land o un Ready incierto se cierra leyendo el PR. Jamás merguea ni repite nada; el retry pide el sí otra vez.
import { reconcileLandOperation, reconcileReadyOperation } from "../src/harness/land-reconcile.ts";
const mergedPr = () => ({ ...pull(), state: "closed", merged: true, merge_commit_sha: merge });
async function landLost() {
 const r = reserved(), p = ports(r, true); const lost = { ...p, readPull: async () => { throw new Error("sin lectura"); }, recordRequest: async (request: unknown) => { const op = r.lifecycle.status === "enabled" ? r.lifecycle.operations.find(o => o.id === "land1") : undefined; assert.ok(op && request && typeof request === "object"); Object.assign(op, { landRequest: request }); if (r.lifecycle.status === "enabled") r.lifecycle.stage = "land"; } };
 assert.equal((await landPullRequest(r, "land1", lost)).status, "unknown"); return r;
}
test("hueco b · land incierto: el PR mergeado con el SHA pedido lo confirma y registra el merge como obra de la operación", async () => {
 const r = await landLost(), out = reconcileLandOperation(r, "land1", mergedPr(), at); assert.equal(out.status, "merged"); if (out.status !== "merged" || out.state.lifecycle.status !== "enabled") return;
 const op = out.state.lifecycle.operations.find(o => o.id === "land1"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "succeeded"); assert.equal(out.state.phase, "ship"); assert.equal(out.state.lifecycle.stage, "ship");
 assert.ok(out.state.lifecycle.merges?.some(m => m.source === "operation" && m.operationId === "land1" && m.mergeSha === merge));
});
test("hueco b · land incierto: PR abierto o cerrado sin merge = el merge no ocurrió: fallido, sin decisión reusable y el retry exige otra", async () => {
 const r = await landLost();
 for (const observed of [pull(), { ...pull(), state: "closed" }]) {
  const out = reconcileLandOperation(r, "land1", observed, at); assert.equal(out.status, "failed"); if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
  const op = out.state.lifecycle.operations.find(o => o.id === "land1"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "failed"); assert.equal(out.state.lifecycle.merges?.length ?? 0, 0);
  const retry = { id: "land2", key: "land2", kind: "land" as const, subjectId: "subject", targetId: null, correlationId: "land2", retryOf: "land1" };
  const lc = out.state.lifecycle; assert.throws(() => life.reserveLifecycleOperation(lc, retry, { ...lc.decisions.find(d => d.id === "land-decision")!, at }, "process", at), /decisión/, "la decisión vieja no se reusa");
 }
});
test("hueco b · land incierto: otra PR o una lectura inválida siguen inciertos y no cambian nada", async () => {
 const r = await landLost(), before = JSON.stringify(r);
 for (const observed of [{ ...pull(), number: 7 }, { nope: true }]) { const out = reconcileLandOperation(r, "land1", observed, at); assert.equal(out.status, "uncertain"); }
 assert.equal(JSON.stringify(r), before);
});
test("R2-1 · land: merge de otro SHA o PR cerrado sin mergear se cierran como fallidos con lo que se vio, nunca como éxito", async () => {
 const r = await landLost(), other = "d".repeat(40);
 for (const [observed, text] of [[{ ...mergedPr(), head: { ...pull().head, sha: other } }, `se mergeó en ${other.slice(0, 12)}`], [{ ...pull(), state: "closed", merged: false }, "se cerró sin mergear"]] as const) {
  const out = reconcileLandOperation(r, "land1", observed, at); assert.equal(out.status, "failed");
  if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
  const op = out.state.lifecycle.operations.find(o => o.id === "land1"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "failed"); assert.equal(out.state.lifecycle.merges?.length ?? 0, 0); assert.ok(out.state.activity.includes(text), out.state.activity);
 }
});
test("hueco b · land reservado que nunca reclamó el merge: nunca salió, se cierra como fallido sin leer nada", () => {
 const r = reserved(); const out = reconcileLandOperation(r, "land1", undefined, at); assert.equal(out.status, "failed");
});
async function readyLost() {
 const r = workflow(); assert.ok(r.lifecycle.status === "enabled");
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "ready1", key: "ready1", kind: "ready", subjectId: "subject", targetId: null, correlationId: "ready1", retryOf: null }, { id: "ready-decision", kind: "ready", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source: "person", at }, "process", at);
 const record = async (request: unknown) => { const op = r.lifecycle.status === "enabled" ? r.lifecycle.operations.find(o => o.id === "ready1") : undefined; assert.ok(op); Object.assign(op, { readyRequest: request }); };
 const result = await markDraftReady(r, "ready1", { runner: fakeRunner(() => { throw new Error("lost"); }), signal: AbortSignal.timeout(5000), beforeReady: async () => {}, recordRequest: record, readPull: (() => { let n = 0; return async () => { if (++n <= 2) return { ...pull(), draft: true }; throw new Error("sin lectura"); }; })() });
 assert.equal(result.status, "unknown"); return r;
}
test("hueco b · ready incierto: draft=false lo confirma; draft=true es fallido; otra PR o lectura inválida queda incierto", async () => {
 const r = await readyLost();
 const done = reconcileReadyOperation(r, "ready1", { ...pull(), draft: false }, at); assert.equal(done.status, "ready"); if (done.status === "ready" && done.state.lifecycle.status === "enabled") { const op = done.state.lifecycle.operations.find(o => o.id === "ready1"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "succeeded"); }
 const still = reconcileReadyOperation(r, "ready1", { ...pull(), draft: true }, at); assert.equal(still.status, "failed");
 for (const observed of [{ ...pull(), number: 7 }, { nope: 1 }]) assert.equal(reconcileReadyOperation(r, "ready1", observed, at).status, "uncertain");
});
test("R2-1 · ready: HEAD cambiado, PR cerrado o mergeado se cierran como fallidos con lo que se vio", async () => {
 const r = await readyLost(), other = "d".repeat(40);
 for (const [observed, text] of [[{ ...pull(), head: { ...pull().head, sha: other } }, `cambió a ${other.slice(0, 12)}`], [{ ...pull(), state: "closed", merged: false }, "se cerró sin mergear"], [mergedPr(), "se mergeó"]] as const) {
  const out = reconcileReadyOperation(r, "ready1", observed, at); assert.equal(out.status, "failed");
  if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
  const op = out.state.lifecycle.operations.find(o => o.id === "ready1"); assert.equal(op?.status === "confirmed" && op.receipt.outcome, "failed"); assert.ok(out.state.activity.includes(text), out.state.activity);
 }
});
test("hueco b · ready reservado sin reclamar: nunca salió, se cierra como fallido", () => {
 const r = workflow(); assert.ok(r.lifecycle.status === "enabled");
 r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "ready1", key: "ready1", kind: "ready", subjectId: "subject", targetId: null, correlationId: "ready1", retryOf: null }, { id: "ready-decision", kind: "ready", subjectId: "subject", targetId: null, configHash: r.lifecycle.pinHash, source: "person", at }, "process", at);
 assert.equal(reconcileReadyOperation(r, "ready1", undefined, at).status, "failed");
});
