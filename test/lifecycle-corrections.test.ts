import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { fixedGitPush, readRemoteBranchHead, type RemoteBranch } from "../src/harness/fixed-git-push.ts";
import type { Runner } from "../src/core/exec.ts";
import { createWorkflow, transition, recipeApprovalHash, isApproved } from "../src/harness/state.ts";
import { parseWorkflow, sourceHash, type WorkflowV2, type Plan, type Evidence } from "../src/harness/model.ts";
import { defaultLifecycleConfig, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import * as life from "../src/harness/lifecycle-state.ts";
import { fakeRunner } from "./helpers/runner.ts";
import { Value } from "typebox/value";
import { CorrectionPushRequestSchema, type DeclaredFinding } from "../src/harness/correction-schema.ts";
import { pushPostPrCorrection, acceptCorrectionPush, reconcileCorrectionPush, closeUnclaimedPush, settledPushedPr } from "../src/harness/correction-push.ts";
import { reconcilePushByRemote } from "../src/harness/push-reconcile.ts";
import { prBaseSha } from "../src/harness/pr-base.ts";
import { markDraftReady } from "../src/harness/draft-ready.ts";
import { adoptPostPrWorkflow, preparePostPrCorrection, activatePostPrCorrection, verifyPostPrCorrection, retryPostPrCorrection, declarePostPrCorrection, closeRefutedPostPrCorrection } from "../src/harness/lifecycle-corrections.ts";
import { currentCorrection } from "../src/harness/execution-scope.ts";
import { SECURITY_ACCEPTED_REPEAT } from "../src/harness/security-convergence.ts";
import { workflowToolAllowed, workflowToolListed, writeWithoutStep } from "../src/harness/permissions.ts";
import { selectLifecycleContinuation } from "../src/harness/lifecycle-continuity.ts";
import { openFindings } from "../src/tui/development-lifecycle-giveup.ts";
import { pending } from "../src/tui/development-lifecycle-fix.ts";
import type { GiveUpRule, ProcessRules } from "../src/harness/process-rules.ts";
const at = "2026-01-01T00:00:00Z", repo = "acme/app", base = "a".repeat(40), head = "b".repeat(40), nextHead = "d".repeat(40), fingerprint = "c".repeat(64), nextFingerprint = "e".repeat(64);
const plan: Plan = { classification: { type: "add", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Feature", approach: "Extend", scope: ["app"], outOfScope: ["new functionality"], cases: [{ id: "D1", description: "works", command: "npm test" }], lenses: [], executor: { mode: "inline", writers: 0 } };
const send = (r: WorkflowV2, event: Parameters<typeof transition>[1]) => transition(r, event, at);
function evidence(kind: Evidence["kind"], id: string = kind, stepId: string | null = ["red", "green"].includes(kind) ? "C1" : null, sha = head, fp = fingerprint): Evidence {
 return { id, kind, stepId, caseId: "D1", command: "npm test", exitCode: kind === "red" ? 1 : 0, outcome: kind === "red" ? "failed" : "passed", output: "observed fixture", head: sha, fingerprint: fp, startedAt: at, finishedAt: at };
}
function draft() {
 let r = createWorkflow({ number: 42, title: "Feature", body: "Scope", url: `https://github.com/${repo}/issues/42`, hash: sourceHash("Feature", "Scope") }, { root: "/fixture", commonDir: "/fixture/.git", branch: "feat/work", baseCommit: base }, "root", at);
 r = send(r, { type: "explored", exploration: { references: [{ path: "app.ts", line: 1, detail: "entry" }], findings: [], approach: "extend", missingFoundation: [], dependencies: [], disposition: "continue", reason: "ready" } }); r = send(r, { type: "inferences", inferences: [] }); r = send(r, { type: "planned", plan }); r = send(r, { type: "approved" }); r = send(r, { type: "step_started", id: "C1" });
 r = send(r, { type: "evidence", evidence: evidence("red") }); r = send(r, { type: "evidence", evidence: evidence("green") }); r = send(r, { type: "step_completed", id: "C1", commit: head, fingerprint }); r = send(r, { type: "evidence", evidence: evidence("verification") }); r = send(r, { type: "verified", fingerprint }); r = send(r, { type: "publishing", head, bodyHash: "legacy-body-hash" }); return send(r, { type: "published", head, url: `https://github.com/${repo}/pull/42`, number: 42 });
}
const subject = () => ({ id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: fingerprint, mergedSha: null });
function pin() { const block = defaultLifecycleConfig(repo, "main"); return { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } }; }
const adoption = { id: "adopt", source: "person", at };
function reviewing(): WorkflowV2 {
 const r = adoptPostPrWorkflow(draft(), pin(), subject(), adoption); assert.equal(r.lifecycle.status, "enabled");
 let lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "review", key: "review", kind: "review", subjectId: "subject", targetId: null, correlationId: "review-correlation", retryOf: null }, { id: "review-decision", kind: "review", subjectId: "subject", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at);
 lifecycle = life.confirmLifecycleOperation(lifecycle, { operationId: "review", correlationId: "review-correlation", subjectId: "subject", targetId: null, verifiedSubjectId: "subject", externalId: "review:1", outcome: "succeeded", at });
 lifecycle = life.ingestLifecycleFinding(lifecycle, { id: "F1", provider: "github", externalId: "123", operationId: "review", subjectId: "subject", text: "Manejar error del app aprobado", severity: "low", resolved: false, outdated: false, at });
 const hash = lifecycle.ledger[0]!.observations[0]!.hash;
 lifecycle = life.disposeLifecycleFinding(lifecycle, { findingId: "F1", subjectId: "subject", observationHash: hash, status: "accepted", evidenceIds: [], reason: "validado", at }); return { ...r, lifecycle };
}
const proposal = (r: WorkflowV2) => ({ operationId: "correction1", findingIds: ["F1"], scope: { source: "person", scopeHash: recipeApprovalHash(r), withinScope: true, risk: "low" }, at });
function coding(start = reviewing()) {
 let r = start; r = preparePostPrCorrection(r, proposal(r)); assert.equal(r.lifecycle.status, "enabled");
 const lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "correction1", key: "correction1", kind: "correction", subjectId: "subject", targetId: null, correlationId: "correction-correlation", retryOf: null }, { id: "correction-decision", kind: "correction", subjectId: "subject", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at);
 return activatePostPrCorrection({ ...r, lifecycle }, "correction1", at);
}
function committed(start = reviewing()) {
 let r = coding(start); const step = r.steps.at(-1); assert.ok(step); r = send(r, { type: "step_started", id: step.id });
 r = send(r, { type: "evidence", evidence: evidence("red", "post-red", step.id, head, nextFingerprint) }); r = send(r, { type: "evidence", evidence: evidence("green", "post-green", step.id, head, nextFingerprint) }); r = send(r, { type: "step_completed", id: step.id, commit: nextHead, fingerprint: nextFingerprint });
 return r;
}
function verified(start = reviewing()) {
 let r = committed(start);
 r = send(r, { type: "evidence", evidence: evidence("verification", "post-verification", null, nextHead, nextFingerprint) }); r = send(r, { type: "verified", fingerprint: nextFingerprint });
 return r;
}
const corrected = () => ({ ...subject(), id: "subject2", headSha: nextHead, contentHash: nextFingerprint });

test("PR adoptado: edit y write se listan con la corrección en coding y su C por hacer; correrlas pide el C activo", () => {
 const view = (r: WorkflowV2) => ["edit", "write"].map(name => [workflowToolListed(r, name), workflowToolAllowed(r, name, {}), writeWithoutStep(r, name)]);
 const same = (r: WorkflowV2, listed: boolean, allowed: boolean, why: (name: string) => string, message: string) => assert.deepEqual(view(r), ["edit", "write"].map(name => [listed, allowed, why(name)]), message);
 const none = () => "";
 // En Review, con el PR adoptado y sin corrección: nada que editar.
 same(reviewing(), false, false, none, "review");
 const planned = preparePostPrCorrection(reviewing(), proposal(reviewing())); same(planned, false, false, none, "corrección planned sin reserva");
 // La corrección autorizada agrega su C pendiente: a la vista, y el bloqueo nombra ese C.
 const r = coding(), step = r.steps.at(-1)!; assert.equal(r.phase, "implement"); assert.equal(step.status, "pending"); assert.equal(step.id, "C2");
 same(r, true, false, name => `Harness: ${name} necesita un C activo. Llamá omi_workflow con action step e id C2 y repetí la llamada: no es un error ni una decisión de la persona.`, "coding con C pendiente");
 same(send(r, { type: "step_started", id: step.id }), true, true, none, "coding con C activo");
 // Sin la reserva pending vigente la corrección no ejecuta código: tampoco se listan.
 assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") return;
 same({ ...r, lifecycle: { ...r.lifecycle, operations: r.lifecycle.operations.filter(o => o.id !== "correction1") } }, false, false, none, "sin reserva");
 same({ ...r, lifecycle: { ...r.lifecycle, pinHash: "otro-pin" } }, false, false, none, "reserva de otro pin");
 // Con el C de la corrección commiteado no queda nada por hacer.
 same(committed(), false, false, none, "corrección commiteada");
});

test("histórico done sigue terminal hasta adopción humana explícita con ownership y HEAD", () => {
 const historical = draft(); assert.equal(historical.status, "complete"); assert.equal(historical.lifecycle.status, "disabled");
 const r = adoptPostPrWorkflow(historical, pin(), subject(), adoption); assert.equal(r.phase, "review"); assert.equal(r.status, "active"); assert.deepEqual(r.publication, historical.publication); assert.equal(r.pullRequest?.number, 42); assert.equal(r.pullRequest?.ownership, "adopted"); assert.deepEqual(historical.lifecycle, { status: "disabled" });
 for (const bad of [{ ...subject(), number: 43 }, { ...subject(), branch: "foreign" }, { ...subject(), headSha: nextHead }, { ...subject(), mergedSha: nextHead }]) assert.throws(() => adoptPostPrWorkflow(historical, pin(), bad, adoption));
 assert.throws(() => adoptPostPrWorkflow(historical, pin(), subject(), { ...adoption, source: "policy" }));
});

test("corrección postPR conserva publicación, aprobación, evidencia previa y presupuesto pre-draft separado", () => {
 const before = reviewing(), r = coding(); assert.equal(r.phase, "implement"); assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") return;
 assert.equal(r.lifecycle.stage, "corrections"); assert.equal(r.lifecycle.budget.roundsUsed, 1); assert.equal(r.lifecycle.budget.attemptsUsed, 2); assert.equal(r.round, before.round); assert.equal(r.maxRounds, 3); assert.equal(isApproved(r), true);
 assert.deepEqual(r.publication, before.publication); assert.deepEqual(r.pullRequest, before.pullRequest); assert.deepEqual(r.evidence, before.evidence); assert.equal(r.steps[0]?.commit, head); assert.equal(r.steps.at(-1)?.id, "C2"); assert.deepEqual(r.steps.at(-1)?.cases, ["D1"]); assert.equal(r.steps.at(-1)?.red, null);
 assert.throws(() => send(r, { type: "retry", reason: "no borrar PR" }));
});

// Cambio de contrato del dueño (2026-11-25): el riesgo bajo lo exige el evaluador automático (source policy). El sí de una
// persona abre la ronda con cualquier riesgo de la receta; alcance, hash y hallazgos se siguen exigiendo igual.
for (const problem of ["scope", "risk", "hash", "finding", "human-required", "stale"]) test(`agrupación ${problem} no abre permiso de código`, () => {
 const r = reviewing(); const p: ReturnType<typeof proposal> = proposal(r);
 if (problem === "scope") p.scope.withinScope = false;
 if (problem === "risk") p.scope = { ...p.scope, source: "policy", risk: "high", authorityHash: "a".repeat(64) } as typeof p.scope;
 if (problem === "hash") p.scope.scopeHash = "wrong";
 if (problem === "finding") p.findingIds = ["foreign"];
 if (problem === "human-required" && r.lifecycle.status === "enabled") r.lifecycle.ledger[0]!.dispositions[0]!.status = "human-required";
 if (problem === "stale" && r.lifecycle.status === "enabled") r.lifecycle = life.bindLifecycleSubject(r.lifecycle, corrected(), adoption);
 assert.throws(() => preparePostPrCorrection(r, p));
});

test("el sí de una persona abre la ronda con una receta de riesgo alto o desconocido; la política, sólo con riesgo bajo", () => {
 for (const risk of ["high", "unknown"] as const) {
  const r = reviewing(); const p = proposal(r); p.scope = { ...p.scope, risk } as typeof p.scope;
  const next = preparePostPrCorrection(r, p); assert.equal(next.lifecycle.status === "enabled" && next.lifecycle.stage, "corrections", risk);
  const outside = proposal(reviewing()); outside.scope = { ...outside.scope, risk, withinScope: false } as typeof outside.scope;
  assert.throws(() => preparePostPrCorrection(reviewing(), outside), /alcance/, "fuera de alcance sigue sin abrir, aunque lo pida una persona");
 }
 const policy = proposal(reviewing()); policy.scope = { ...policy.scope, source: "policy", risk: "low", authorityHash: "a".repeat(64) } as typeof policy.scope;
 assert.equal(preparePostPrCorrection(reviewing(), policy).lifecycle.status, "enabled", "la política con riesgo bajo y autoridad abre");
});

test("la nueva C exige rojo/verde propios; no puede usar el commit ni los D verdes pre-PR", () => {
 let r = coding(); r = send(r, { type: "step_started", id: "C2" });
 assert.throws(() => send(r, { type: "evidence", evidence: evidence("green", "early", "C2") }));
 assert.throws(() => verifyPostPrCorrection(r, "correction1", corrected(), { clean: true, ancestor: true }, at));
 const done = verified(); assert.throws(() => send(done, { type: "publishing", head: nextHead, bodyHash: "no-duplicate-pr" })); assert.throws(() => send(done, { type: "retry", reason: "post-PR no borra publication" })); const ready = verifyPostPrCorrection(done, "correction1", corrected(), { clean: true, ancestor: true }, at);
 assert.equal(ready.lifecycle.status, "enabled"); if (ready.lifecycle.status !== "enabled") return;
 assert.equal(ready.lifecycle.currentSubject, "subject2"); assert.equal(ready.lifecycle.budget.roundsUsed, 1); assert.equal(ready.pullRequest?.head, head, "HEAD remoto sólo cambia después de observar push");
 assert.equal(ready.lifecycle.operations.find(o => o.id === "correction1")?.status, "confirmed"); assert.equal(ready.lifecycle.checks.filter(c => c.subjectId === "subject2").length, 0);
 assert.throws(() => verifyPostPrCorrection(done, "correction1", { ...corrected(), headSha: head, contentHash: fingerprint }, { clean: true, ancestor: true }, at));
 assert.throws(() => verifyPostPrCorrection(done, "correction1", corrected(), { clean: false, ancestor: true }, at));
 assert.throws(() => verifyPostPrCorrection(done, "correction1", corrected(), { clean: true, ancestor: false }, at));
});

function pushing() {
 const r = verifyPostPrCorrection(verified(), "correction1", corrected(), { clean: true, ancestor: true }, at); assert.equal(r.lifecycle.status, "enabled");
 const lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "push1", key: "push1", kind: "push", subjectId: "subject2", targetId: null, correlationId: "push-correlation", retryOf: null }, { id: "push-decision", kind: "push", subjectId: "subject2", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at); return { ...r, lifecycle };
}
function pushPorts(r: ReturnType<typeof pushing>, lost = false) {
 let remoteHead = head, claims = 0, origin = `https://github.com/${repo}.git`;
 const currentPr = async () => ({ number: 42, state: "open", draft: true, merged: false, merge_commit_sha: null, head: { sha: remoteHead, ref: "feat/work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } } });
 const runner = fakeRunner((_command, args) => { if (args.includes("get-url")) return { stdout: `${origin}\n` }; if (!args.includes("push")) return { code: 0 }; remoteHead = nextHead; if (lost) throw new Error("Response lost"); return { code: 0 }; });
 return { runner, repository: async () => ({ full_name: repo, default_branch: "main" }), signal: AbortSignal.timeout(5000), beforePush: async () => {}, currentPr, snapshot: async () => ({ head: nextHead, fingerprint: nextFingerprint, clean: true, branch: "feat/work", ancestor: true }),
  recordRequest: async (input: unknown) => { assert.equal(claims, 0, "claim exclusivo; recuperar sólo observa"); assert.ok(Value.Check(CorrectionPushRequestSchema, input)); claims++; const op = r.lifecycle.operations.find(o => o.id === "push1"); assert.ok(op); op.pushRequest = input; }, claims: () => claims, changeOrigin: (url: string) => { origin = url; },
 };
}
for (const lost of [false, true]) test(`push normal fija SHA/ref del mismo PR; respuesta perdida=${lost} no redispacha`, async () => {
 const r = pushing(), p = pushPorts(r, lost), result = await pushPostPrCorrection(r, "push1", p); assert.equal(result.status, "confirmed"); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 1); assert.equal(p.claims(), 1);
 const command = p.runner.commands.find(c => c.args.includes("push")); assert.ok(command); assert.equal(command.command, "git"); assert.ok(command.args.includes(`${nextHead}:refs/heads/feat/work`)); assert.ok(command.args.includes("--no-follow-tags")); assert.ok(command.args.includes("--no-mirror")); assert.ok(command.args.includes(`https://github.com/${repo}.git`)); assert.ok(!command.args.includes("origin"), "el efecto no vuelve a resolver un alias mutable"); assert.ok(!command.args.some(a => a.includes("--force") || a.startsWith("+") || a.endsWith(":refs/heads/main")));
 const done = acceptCorrectionPush(r, "push1", await p.currentPr(), at); assert.equal(done.phase, "review"); assert.equal(done.pullRequest?.number, 42); assert.equal(done.pullRequest?.head, nextHead); assert.deepEqual(done.publication, r.publication); assert.equal(done.lifecycle.status, "enabled"); if (done.lifecycle.status === "enabled") { assert.equal(done.lifecycle.budget.roundsUsed, 1); assert.equal(done.lifecycle.budget.attemptsUsed, 3); }
 await assert.rejects(pushPostPrCorrection(r, "push1", p)); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 1);
});

// Main avanza: GitHub fija `pull.base.sha` en la punta de main con cada push al PR. El recibo del push guarda la base que
// GitHub informó al confirmarlo, si cambió; el sujeto no se reescribe. Review, ready y Land del HEAD nuevo esperan esa base.
for (const moved of [false, true]) test(`push confirmado con la base del PR ${moved ? "movida por GitHub" : "igual"}: recibo y base esperada del HEAD nuevo`, async () => {
 const r = pushing(), p = pushPorts(r), observedBase = moved ? "9".repeat(40) : base;
 assert.equal((await pushPostPrCorrection(r, "push1", p)).status, "confirmed");
 const observed = { ...(await p.currentPr()), base: { sha: observedBase, ref: "main", repo: { full_name: repo } } };
 const done = parseWorkflow(JSON.stringify(acceptCorrectionPush(r, "push1", observed, at))); assert.ok(done.lifecycle.status === "enabled");
 const s = done.lifecycle, push = s.operations.find(o => o.id === "push1"), subject = s.subjects.find(x => x.id === "subject2")!;
 assert.equal(push?.status === "confirmed" && push.receipt.externalId, moved ? `pull:42:${nextHead}:base:${observedBase}` : `pull:42:${nextHead}`, "sin cambio de base, el recibo de siempre");
 assert.equal(subject.baseSha, base, "el sujeto no se reescribe"); assert.equal(prBaseSha(s, subject), observedBase);
 assert.equal(prBaseSha(s, s.subjects.find(x => x.id === "subject")!), base, "el sujeto anterior sigue con su base");
 // Ready del HEAD nuevo: exige la base que GitHub informó, no la del sujeto ni otra.
 const lifecycle = life.reserveLifecycleOperation(s, { id: "ready1", key: "ready1", kind: "ready", subjectId: "subject2", targetId: null, correlationId: "ready1", retryOf: null }, { id: "ready-decision", kind: "ready", subjectId: "subject2", targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
 const reserved = { ...done, lifecycle }, claimed: unknown[] = [];
 const ready = (sha: string) => markDraftReady(reserved, "ready1", { runner: fakeRunner(), signal: AbortSignal.timeout(5000), beforeReady: async () => {}, recordRequest: async request => { claimed.push(request); }, readPull: async () => ({ ...observed, draft: false, base: { ...observed.base, sha } }) });
 await assert.rejects(ready(moved ? base : "8".repeat(40)), /PR\/HEAD ajeno antes de ready/);
 assert.equal((await ready(observedBase)).status, "ready");
});
// GitHub fija la base del PR con el push, pero puede informarla después que el HEAD nuevo. Antes de dar el recibo sin base
// nueva, OMI relee con las mismas esperas del push, sólo si main se movió y la lectura todavía trae la base anterior.
const prWith = (sha: string, ref = "main") => ({ number: 42, state: "open", draft: false, merged: false, merge_commit_sha: null, head: { sha: nextHead, ref: "feat/work", repo: { full_name: repo } }, base: { sha, ref, repo: { full_name: repo } } });
function settling(reads: unknown[], tip: string | Error = "9".repeat(40)) {
 const log = { reads: 0, tips: 0, waits: [] as number[] };
 const deps = { signal: new AbortController().signal, delays: [500, 1000, 2000, 4000], wait: async (ms: number) => { log.waits.push(ms); },
  readPr: async () => { const next = reads[Math.min(log.reads++, reads.length - 1)]; if (next instanceof Error) throw next; return next; },
  baseTip: async () => { log.tips++; if (tip instanceof Error) throw tip; return tip; } };
 return { deps, log };
}
test("tras el push: con la base nueva ya informada, o con main sin mover, no relee", async () => {
 const moved = settling([]); assert.deepEqual(await settledPushedPr(prWith("9".repeat(40)), base, moved.deps), prWith("9".repeat(40)));
 assert.deepEqual(moved.log, { reads: 0, tips: 0, waits: [] }, "la base ya cambió: ni la punta lee");
 const still = settling([], base); assert.deepEqual(await settledPushedPr(prWith(base), base, still.deps), prWith(base));
 assert.deepEqual(still.log, { reads: 0, tips: 1, waits: [] }, "main en la base anterior: la base vieja es la correcta");
 const unknownTip = settling([], new Error("sin red")); assert.deepEqual(await settledPushedPr(prWith(base), base, unknownTip.deps), prWith(base));
 assert.deepEqual(unknownTip.log.waits, [], "sin la punta no hay evidencia de demora: sigue como siempre");
});
test("tras el push con main movido: relee con las esperas del push hasta ver la base nueva, y si no llega sigue con la vieja", async () => {
 const late = settling([new Error("502"), prWith(base), prWith("9".repeat(40))]);
 assert.deepEqual(await settledPushedPr(prWith(base), base, late.deps), prWith("9".repeat(40)));
 assert.deepEqual(late.log.waits, [500, 1000, 2000], "corta apenas la ve; una lectura fallida no corta");
 const never = settling([prWith(base)]);
 assert.deepEqual(await settledPushedPr(prWith(base), base, never.deps), prWith(base));
 assert.deepEqual(never.log.waits, [500, 1000, 2000, 4000]); assert.equal(never.log.reads, 4);
 // Otra rama base u otro HEAD en la relectura no es la base del push: no se toma.
 const foreign = settling([prWith("9".repeat(40), "release"), { ...prWith("9".repeat(40)), head: { sha: "f".repeat(40), ref: "feat/work", repo: { full_name: repo } } }]);
 assert.deepEqual(await settledPushedPr(prWith(base), base, foreign.deps), prWith(base));
});

test("un recibo de push con otra forma, de otro HEAD o de un push fallido no cambia la base esperada", () => {
 const s = pushing().lifecycle; assert.ok(s.status === "enabled"); const subject = s.subjects.find(x => x.id === "subject2")!;
 const op = s.operations.find(o => o.id === "push1")!;
 const confirmed = (externalId: string, outcome: "succeeded" | "failed" = "succeeded") => ({ ...s, operations: s.operations.map(o => o.id !== op.id ? o : { ...o, pushRequest: { repo, pr: 42, branch: "feat/work", base: "main", beforeHead: head, head: nextHead, fingerprint: nextFingerprint, correctionId: "correction1", correlationId: o.correlationId }, status: "confirmed" as const, receipt: { operationId: o.id, correlationId: o.correlationId, subjectId: o.subjectId, targetId: null, externalId, outcome, verifiedSubjectId: o.subjectId, at } }) });
 assert.equal(prBaseSha(confirmed(`pull:42:${nextHead}:base:${"9".repeat(40)}`), subject), "9".repeat(40));
 for (const externalId of [`pull:42:${head}:base:${"9".repeat(40)}`, `pull:43:${nextHead}:base:${"9".repeat(40)}`, `pull:42:${nextHead}:base:main`, `pull:42:${nextHead}`]) assert.equal(prBaseSha(confirmed(externalId), subject), base, externalId);
 assert.equal(prBaseSha(confirmed(`pull:42:${nextHead}:base:${"9".repeat(40)}`, "failed"), subject), base, "un push fallido no fija nada");
});

test("cambiar origin durante el claim no desvía el efecto del destino literal validado", async () => {
 const r = pushing(), p = pushPorts(r), claim = p.recordRequest;
 p.recordRequest = async input => { await claim(input); p.changeOrigin("https://github.com/foreign/app.git"); };
 assert.equal((await pushPostPrCorrection(r, "push1", p)).status, "confirmed");
 const push = p.runner.commands.find(c => c.args.includes("push")); assert.ok(push); assert.ok(push.args.includes(`https://github.com/${repo}.git`)); assert.ok(!push.args.includes("origin"));
});

test("una reserva unknown bloquea también checks y completar C por las tools nativas", () => {
 let r = coding(); r = send(r, { type: "step_started", id: "C2" }); r = send(r, { type: "evidence", evidence: evidence("red", "post-red", "C2") }); r = send(r, { type: "evidence", evidence: evidence("green", "post-green", "C2") }); assert.equal(r.lifecycle.status, "enabled");
 r.lifecycle = life.markLifecycleUnknown(r.lifecycle, "correction1", "incierto", at);
 assert.throws(() => send(r, { type: "step_completed", id: "C2", commit: nextHead, fingerprint }));
 assert.throws(() => send(r, { type: "evidence", evidence: evidence("red", "unknown-red", "C2") }));
});

test("human-required posterior invalida el grupo antes de activar o acreditar corrección", () => {
 for (const stage of ["activate", "verify"]) {
  let r = stage === "activate" ? preparePostPrCorrection(reviewing(), proposal(reviewing())) : verified(); assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") return;
  const f = r.lifecycle.ledger[0]; assert.ok(f); const o = f.observations.at(-1); assert.ok(o);
  r.lifecycle = life.disposeLifecycleFinding(r.lifecycle, { findingId: f.id, subjectId: "subject", observationHash: o.hash, status: "human-required", evidenceIds: [], reason: "Nuevo riesgo", at });
  if (stage === "activate") { r.lifecycle = life.reserveLifecycleOperation(r.lifecycle, { id: "correction1", key: "c1", kind: "correction", subjectId: "subject", targetId: null, correlationId: "c1", retryOf: null }, { id: "decision2", kind: "correction", subjectId: "subject", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at); assert.throws(() => activatePostPrCorrection(r, "correction1", at)); }
  else assert.throws(() => verifyPostPrCorrection(r, "correction1", corrected(), { clean: true, ancestor: true }, at));
 }
});

test("D fallido después del commit tiene salida propia acotada sin perder PR ni historial", () => {
 let r = committed(); r = send(r, { type: "evidence", evidence: { ...evidence("verification", "failed-D", null, nextHead, nextFingerprint), exitCode: 1, outcome: "failed" } });
 const retry = retryPostPrCorrection(r, "correction1", { head: nextHead, fingerprint: nextFingerprint, clean: true }, "D falló", at);
 assert.equal(retry.phase, "review"); assert.deepEqual(retry.publication, r.publication); assert.deepEqual(retry.evidence, r.evidence); assert.equal(retry.lifecycle.status, "enabled"); if (retry.lifecycle.status !== "enabled") return;
 assert.equal(retry.lifecycle.budget.roundsUsed, 1); assert.equal(retry.lifecycle.operations.find(o => o.id === "correction1")?.status, "confirmed");
 const prepared = preparePostPrCorrection(retry, { ...proposal(retry), operationId: "correction2" }); assert.equal(prepared.lifecycle.status, "enabled"); if (prepared.lifecycle.status === "enabled") assert.equal(prepared.lifecycle.corrections?.at(-1)?.startHead, nextHead);
});

test("tras el commit de la corrección, avisos de security no abren la salida de retry post-PR; un blocker sí", () => {
 const flagged = (findings: string[], severities: ("blocker" | "aviso")[]) => { const r = committed(); r.reviews = [...r.reviews, { lens: "security", fingerprint: nextFingerprint, verdict: "fail", findings, severities, at }]; return r; };
 const observed = { head: nextHead, fingerprint: nextFingerprint, clean: true };
 assert.throws(() => retryPostPrCorrection(flagged(["app.ts:1 · el log podría crecer"], ["aviso"]), "correction1", observed, "security avisó", at), /no hay fallo/);
 const retry = retryPostPrCorrection(flagged(["app.ts:2 · manda el diff a otro servidor", "app.ts:1 · el log podría crecer"], ["blocker", "aviso"]), "correction1", observed, "security marcó un blocker", at);
 assert.equal(retry.phase, "review");
});

test("seguridad fallada y aceptada por una persona sobre el commit de corrección no es un fallo para retry post-PR", () => {
 const flagged = (accepted: string) => { const r = committed(); r.reviews = [...r.reviews, { lens: "security", fingerprint: nextFingerprint, verdict: "fail", findings: ["app.ts:2 · manda el diff a otro servidor"], at }]; r.acceptedRisks = [{ fingerprint: accepted, findings: ["app.ts:2 · manda el diff a otro servidor"], reason: "Preexistente en main", at }]; return r; };
 const observed = { head: nextHead, fingerprint: nextFingerprint, clean: true };
 assert.throws(() => retryPostPrCorrection(flagged(nextFingerprint), "correction1", observed, "security marcó un blocker", at), /no hay fallo/);
 assert.equal(retryPostPrCorrection(flagged(fingerprint), "correction1", observed, "security marcó un blocker", at).phase, "review", "lo aceptado sobre otro contenido no cuenta");
});

// Riesgo pendiente de #100: con el PR adoptado no hay retry ni refresh, y lo aceptado sobre HEADs que ya no se mergean
// llenaba el tope de 10 sin salida. Cada ronda conserva sólo lo aceptado sobre el HEAD del PR del que parte.
const acceptance = (fp: string, line: number) => ({ fingerprint: fp, findings: [`app.ts:${line} · manda el diff a otro servidor`], reason: "Preexistente en main", at });
const older = (n: number) => Array.from({ length: n }, (_, i) => acceptance(String(i).padStart(64, "0"), i + 2));
const TOKEN = "app.ts:9 · manda el token a otro servidor";
const flaggedNext = (r: WorkflowV2): WorkflowV2 => ({ ...r, reviews: [...r.reviews, { lens: "security", fingerprint: nextFingerprint, verdict: "fail", findings: [TOKEN], at }] });
test("una ronda post-PR conserva sólo lo aceptado sobre el HEAD del que parte; la ronda acepta otro riesgo y lo conserva al verificar", () => {
 assert.deepEqual(coding({ ...reviewing(), acceptedRisks: [acceptance(fingerprint, 1), ...older(9)] }).acceptedRisks, [acceptance(fingerprint, 1)], "lo de HEADs anteriores no pasa de ronda");
 const r = send(flaggedNext(committed({ ...reviewing(), acceptedRisks: [acceptance(fingerprint, 1), ...older(9)] })), { type: "risk_accepted", fingerprint: nextFingerprint, findings: [TOKEN], reason: "Se sigue en #7" });
 assert.deepEqual(r.acceptedRisks?.map(a => a.fingerprint), [fingerprint, nextFingerprint]);
 let done = send(r, { type: "evidence", evidence: evidence("verification", "post-verification", null, nextHead, nextFingerprint) }); done = send(done, { type: "verified", fingerprint: nextFingerprint });
 assert.deepEqual(verifyPostPrCorrection(done, "correction1", corrected(), { clean: true, ancestor: true }, at).acceptedRisks, r.acceptedRisks, "verificar la ronda no borra lo aceptado en ella");
});
test("una ronda post-PR sin nada aceptado sobre su HEAD de partida deja el estado sin el campo", () => {
 const r = coding({ ...reviewing(), acceptedRisks: older(3) });
 assert.equal("acceptedRisks" in r, false);
});
// Revisión adversarial (tope-repetido-aceptado-se-borra): lo aceptado sobre F0 que la convergencia bajó como repetido en F1
// sigue en lo que se mergea. Si la ronda que parte de F1 lo descartaba, en F2 volvía a frenar aunque su archivo no cambió.
test("una ronda post-PR conserva lo aceptado que la revisión de su HEAD de partida repite como aceptado", () => {
 const repeated = (prefix: string) => ({ ...reviewing(), acceptedRisks: older(3), reviews: [{ lens: "security" as const, fingerprint, verdict: "fail" as const, findings: [`${prefix}${SECURITY_ACCEPTED_REPEAT} · app.ts:3 · manda el diff a otro servidor`], severities: ["aviso" as const], at }] });
 for (const prefix of ["", "parte 2/2 · "]) assert.deepEqual(coding(repeated(prefix)).acceptedRisks, [older(3)[1]], prefix || "sin parte");
 // Review 1 de Sonnet: de una aceptación de varios hallazgos pasa sólo lo que se repite; lo corregido no sigue aceptado.
 const group = { ...repeated(""), acceptedRisks: [{ ...older(3)[1]!, findings: ["app.ts:3 · manda el diff a otro servidor", "app.ts:7 · loguea el diff"] }] };
 assert.deepEqual(coding(group).acceptedRisks, [older(3)[1]]);
});
test("con el PR adoptado, el tope de riesgos aceptados no ofrece retry ni refresh, que el reducer rechaza", () => {
 // Un estado de v0.35.0, que llegó a 10 a mitad de una ronda: no se destraba, y el texto dice la única salida.
 const r = flaggedNext(committed()); r.acceptedRisks = older(10);
 assert.throws(() => send(r, { type: "risk_accepted", fingerprint: nextFingerprint, findings: [TOKEN], reason: "Se sigue en #7" }), (e: Error) => /tope de 10/.test(e.message) && /\/omi-work stop/.test(e.message) && !/usá retry|\/omi-work refresh/.test(e.message));
 // Review 2 de Sonnet: cada rechazo con su motivo. retry y extra-round tienen guard propio; refresh lo frena el invariante del
 // PR adoptado, porque source_changed deja publication en none.
 assert.throws(() => send(r, { type: "retry", reason: "tope" }), /post-PR usa corrección propia; retry no puede/);
 assert.throws(() => send(r, { type: "source_changed", source: r.source }), /ownership sin identidad durable de PR/);
 assert.throws(() => send(r, { type: "round_added", reason: "tope" }), /post-PR usa corrección propia; no suma vueltas/);
 assert.equal(send(r, { type: "pause", reason: "tope" }).status, "paused");
});

test("verified nativo no acredita D históricos fuera del ámbito de la corrección", () => {
 const r = verified(); assert.equal(r.lifecycle.status, "enabled"); if (r.lifecycle.status !== "enabled") return;
 const round = r.lifecycle.corrections?.[0]; assert.ok(round); round.evidenceOffset = r.evidence.length; r.phase = "verify";
 assert.throws(() => send(r, { type: "verified", fingerprint: nextFingerprint }), /verificación|caso|ámbito/);
});

test("transporte privado usa objetos locales sin heredar rewrites ni mover worktree; remoto sólo fake", async t => {
 const directory = await realpath(await mkdtemp(join(tmpdir(), "omi-push-objects-"))); t.after(() => rm(directory, { recursive: true, force: true }));
 const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "0" };
 const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: directory, env, encoding: "utf8" }).trim();
 git("init", "-b", "feat/work"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test"); await writeFile(join(directory, "app.ts"), "fixture"); git("add", "."); git("commit", "-m", "test: object"); const sha = git("rev-parse", "HEAD");
 git("config", "url.https://foreign.invalid/.insteadOf", "https://github.com/"); let pushes = 0;
 const runner: Runner = { async run(command, args, options = {}) {
  assert.equal(command, "git"); const childEnv = { ...env, ...options.env };
  if (args.includes("push")) {
   pushes++; assert.ok(args.includes(`https://github.com/${repo}.git`)); assert.equal(execFileSync("git", ["cat-file", "-t", sha], { cwd: options.cwd, env: childEnv, encoding: "utf8" }).trim(), "commit");
   assert.doesNotMatch(execFileSync("git", ["config", "--list"], { cwd: options.cwd, env: childEnv, encoding: "utf8" }), /foreign|insteadof/i);
   return { code: 0, stdout: "", stderr: "" };
  }
  return { code: 0, stdout: execFileSync("git", args, { cwd: options.cwd, env: childEnv, encoding: "utf8" }), stderr: "" };
 } };
 await fixedGitPush({ root: directory, commonDir: join(directory, ".git"), branch: "feat/work", baseCommit: sha }, `https://github.com/${repo}.git`, { repo, pr: 42, branch: "feat/work", base: "main", beforeHead: sha, head: sha, fingerprint, correctionId: "fixture", correlationId: "fixture" }, runner, AbortSignal.timeout(5000));
 assert.equal(pushes, 1); assert.equal(git("rev-parse", "HEAD"), sha);
});

test("sin permiso vivo, HEAD remoto ajeno o PR mergeado no muta ni abre otro PR", async () => {
 for (const problem of ["gate", "foreign", "merged", "dirty", "origin", "multiple-origin", "default-branch"]) {
  const r = pushing(), p = pushPorts(r);
  if (problem === "gate") p.beforePush = async () => { throw new Error("No aprobado"); };
  const remote = p.currentPr; p.currentPr = async () => { const pr = await remote(); return { ...pr, merged: problem === "merged", head: { ...pr.head, sha: problem === "foreign" ? "f".repeat(40) : head } }; };
  if (problem === "dirty") p.snapshot = async () => ({ head: nextHead, fingerprint: nextFingerprint, clean: false, branch: "feat/work", ancestor: true });
  if (problem === "origin" || problem === "multiple-origin") p.runner = fakeRunner(() => ({ stdout: problem === "origin" ? "https://github.com/foreign/app.git\n" : `https://github.com/${repo}.git\nhttps://github.com/${repo}.git\n` }));
  if (problem === "default-branch") p.repository = async () => ({ full_name: repo, default_branch: "feat/work" });
  await assert.rejects(pushPostPrCorrection(r, "push1", p)); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 0); assert.equal(p.claims(), 0);
 }
});

// Reconciliación del push: leer el PR, nunca repetir el push (caso real: la API tardó en reflejar el HEAD nuevo).
const prAt = (sha: string, state = "open") => ({ number: 42, state, draft: true, merged: false, merge_commit_sha: null, head: { sha, ref: "feat/work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } } });
async function pushedButUnseen(delays: number[] = []) {
 const r = pushing(), p = pushPorts(r), seenAfterPush: number[] = [], waits: number[] = [];
 const stale = { ...p, currentPr: async () => { if (p.runner.commands.some(c => c.args.includes("push"))) seenAfterPush.push(1); return prAt(head); }, wait: async (ms: number) => { waits.push(ms); }, readDelays: delays };
 const result = await pushPostPrCorrection(r, "push1", stale);
 return { r, p, result, reads: seenAfterPush.length, waits };
}
test("push sin HEAD visible: lee el PR varias veces con espera y recién entonces queda incierto, sin repetir el push", async () => {
 const { p, result, reads, waits } = await pushedButUnseen([10, 20, 30, 40]);
 assert.equal(result.status, "unknown"); assert.equal(reads, 5); assert.deepEqual(waits, [10, 20, 30, 40]); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 1);
});
test("push cuyo HEAD aparece en la tercera lectura se confirma", async () => {
 const r = pushing(), p = pushPorts(r); let after = 0;
 const result = await pushPostPrCorrection(r, "push1", { ...p, wait: async () => {}, readDelays: [1, 1, 1, 1],
  currentPr: async () => { if (!p.runner.commands.some(c => c.args.includes("push"))) return prAt(head); return prAt(++after >= 3 ? nextHead : head); } });
 assert.equal(result.status, "confirmed"); assert.equal(after, 3);
});
test("reconciliar un push pendiente: el HEAD nuevo en el PR lo confirma y pasa a Review", async () => {
 const { r } = await pushedButUnseen(); const op = r.lifecycle.status === "enabled" ? r.lifecycle.operations.find(o => o.id === "push1") : undefined; assert.equal(op?.status, "pending"); assert.ok(op?.pushRequest);
 const out = reconcileCorrectionPush(r, "push1", prAt(nextHead), at, onRemote(nextHead)); assert.equal(out.status, "accepted");
 if (out.status === "accepted" && out.state.lifecycle.status === "enabled") { assert.equal(out.state.phase, "review"); assert.equal(out.state.lifecycle.stage, "review"); const done = out.state.lifecycle.operations.find(o => o.id === "push1"); assert.equal(done?.status === "confirmed" && done.receipt.outcome, "succeeded"); }
});
test("reconciliar un push pendiente: HEAD anterior con el PR abierto lo confirma como fallido y habilita el retry normal", async () => {
 const { r } = await pushedButUnseen(); const out = reconcileCorrectionPush(r, "push1", prAt(head), at, onRemote(head)); assert.equal(out.status, "failed");
 assert.ok(out.status === "failed" && out.state.lifecycle.status === "enabled"); if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
 const failed = out.state.lifecycle.operations.find(o => o.id === "push1"); assert.equal(failed?.status === "confirmed" && failed.receipt.outcome, "failed"); assert.equal(out.state.lifecycle.stage, "corrections");
 const retry = life.reserveLifecycleOperation(out.state.lifecycle, { id: "push2", key: "push2", kind: "push", subjectId: "subject2", targetId: null, correlationId: "push-correlation-2", retryOf: "push1" }, { id: "push-decision-2", kind: "push", subjectId: "subject2", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at);
 assert.equal(retry.operations.at(-1)?.status, "pending");
});
test("R3-1: PR cerrado o mergeado con el remoto en el HEAD anterior: el push no llegó, cierra como fallido y no cambia el PR", async () => {
 const { r } = await pushedButUnseen();
 for (const observed of [prAt(head, "closed"), { ...prAt(head, "closed"), merged: true }]) {
  const out = reconcileCorrectionPush(r, "push1", observed, at, onRemote(head)); assert.equal(out.status, "failed");
  assert.ok(out.status === "failed" && out.cause === "pr-closed" && out.head === head && out.state.activity.includes("el push no llegó") && out.state.lifecycle.status === "enabled"); if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
  const op = out.state.lifecycle.operations.find(o => o.id === "push1"); assert.ok(op && op.status === "confirmed" && op.receipt.outcome === "failed");
 }
});
test("R3-1: PR cerrado o mergeado con el remoto ya en el HEAD pedido: el push llegó pero el PR no admite Review; cierra como fallido sin quedar incierto", async () => {
 const { r } = await pushedButUnseen();
 for (const observed of [prAt(head, "closed"), { ...prAt(head, "closed"), merged: true }]) {
  const out = reconcileCorrectionPush(r, "push1", observed, at, onRemote(nextHead)); assert.equal(out.status, "failed");
  assert.ok(out.status === "failed" && out.cause === "pr-closed" && out.state.activity.includes("el push llegó") && out.state.activity.includes("no está abierto"));
 }
 assert.equal(reconcileCorrectionPush(r, "push1", { ...prAt(nextHead, "closed"), merged: true }, at, onRemote(nextHead)).status, "accepted");
});
test("R3-1: un PR cerrado (state closed, no sólo mergeado) nunca recibe el push: el chequeo previo lo rechaza sin reclamar", async () => {
 const r = pushing(), p = pushPorts(r), remote = p.currentPr; p.currentPr = async () => ({ ...(await remote()), state: "closed" });
 await assert.rejects(pushPostPrCorrection(r, "push1", p)); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 0); assert.equal(p.claims(), 0);
});

// R1: «HEAD viejo» en la API REST (eventualmente consistente) no prueba que el push no llegó: manda el ref remoto.
const onRemote = (sha: string): RemoteBranch => ({ kind: "sha", sha });
test("R1: el PR muestra el HEAD viejo pero el ref remoto ya tiene el push: no se cierra como fallido, se espera a la API", async () => {
 const { r } = await pushedButUnseen(); const out = reconcileCorrectionPush(r, "push1", prAt(head), at, onRemote(nextHead));
 assert.equal(out.status, "uncertain"); assert.ok(out.status === "uncertain" && out.retry === "api" && out.reason.includes("/omi-work fix") && out.reason.includes(nextHead.slice(0, 12)));
});
test("R2-2: rama remota ausente con el PR cerrado o mergeado se cierra como fallida y dice que la rama ya no existe; con el PR abierto sigue incierta", async () => {
 const { r } = await pushedButUnseen();
 for (const observed of [prAt(head, "closed"), { ...prAt(head, "closed"), merged: true }]) {
  const out = reconcileCorrectionPush(r, "push1", observed, at, { kind: "absent" }); assert.equal(out.status, "failed"); assert.ok(out.status === "failed" && out.cause === "branch-gone");
  assert.ok(out.status === "failed" && out.state.activity.includes("La rama remota ya no existe")); const op = out.state.lifecycle.status === "enabled" && out.state.lifecycle.operations.find(o => o.id === "push1"); assert.ok(op && op.status === "confirmed" && op.receipt.outcome === "failed");
 }
 assert.equal(reconcileCorrectionPush(r, "push1", prAt(head), at, { kind: "absent" }).status, "uncertain");
});
test("R1: sin poder leer el ref remoto o con la rama ausente nunca es failed y el motivo dice cómo reintentar la lectura", async () => {
 const { r } = await pushedButUnseen();
 for (const remote of [{ kind: "unreadable", reason: "sin red" }, { kind: "absent" }] satisfies RemoteBranch[]) {
  const out = reconcileCorrectionPush(r, "push1", prAt(head), at, remote); assert.equal(out.status, "uncertain"); assert.ok(out.status === "uncertain" && out.reason.includes("/omi-work fix") && out.reason.includes("no se repite el push"));
 }
});
test("R3: otro HEAD en el remoto (push humano) cierra el push como fallido con el motivo, sin sobrescribir", async () => {
 const { r } = await pushedButUnseen(); const other = "c".repeat(40);
 for (const seen of [prAt(other), prAt(head)]) {
  const out = reconcileCorrectionPush(r, "push1", seen, at, onRemote(other));
  assert.equal(out.status, "failed"); assert.ok(out.status === "failed" && out.cause === "foreign-head" && out.head === other && out.state.lifecycle.status === "enabled"); if (out.status !== "failed" || out.state.lifecycle.status !== "enabled") return;
  assert.match(out.state.activity, new RegExp(`El PR avanzó a ${other.slice(0, 12)} fuera de OMI`));
  const closed = out.state.lifecycle.operations.find(o => o.id === "push1"); assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed"); assert.equal(out.state.lifecycle.stage, "corrections");
 }
});
test("R1: la lectura del remoto manda aunque la API muestre cualquier cosa: con el HEAD nuevo en el PR se acepta sin mirar el remoto", async () => {
 const { r } = await pushedButUnseen(); assert.equal(reconcileCorrectionPush(r, "push1", prAt(nextHead), at, { kind: "unreadable", reason: "x" }).status, "accepted");
});

function reconcileDeps(r: WorkflowV2, reads: unknown[], remote: RemoteBranch | (() => RemoteBranch)) {
 const waits: number[] = []; let prReads = 0, remoteReads = 0;
 return { waits, counts: () => ({ prReads, remoteReads }), deps: { signal: AbortSignal.timeout(5000), delays: [1, 2, 3], wait: async (ms: number) => { waits.push(ms); }, at: () => at,
  readPr: async () => { const value = reads[Math.min(prReads, reads.length - 1)]; prReads++; return value; },
  readRemote: async () => { remoteReads++; return typeof remote === "function" ? remote() : remote; } } };
}
test("R1: reconciliar espera a que la API refleje el push que el ref remoto ya tiene y lo acepta", async () => {
 const { r } = await pushedButUnseen(); const t = reconcileDeps(r, [prAt(head), prAt(head), prAt(nextHead)], onRemote(nextHead));
 const out = await reconcilePushByRemote(r, "push1", t.deps); assert.equal(out.status, "accepted"); assert.deepEqual(t.waits, [1, 2]); assert.equal(t.counts().remoteReads, 1);
});
test("R1: si la API sigue vieja tras todas las lecturas queda incierto (nunca failed) y no hay ningún push", async () => {
 const { r } = await pushedButUnseen(); const t = reconcileDeps(r, [prAt(head)], onRemote(nextHead));
 const out = await reconcilePushByRemote(r, "push1", t.deps); assert.equal(out.status, "uncertain"); assert.deepEqual(t.waits, [1, 2, 3]);
});
test("R1: lectura stale del PR + ref remoto en el HEAD anterior = el push no llegó (failed); sin ref legible no", async () => {
 const { r } = await pushedButUnseen();
 assert.equal((await reconcilePushByRemote(r, "push1", reconcileDeps(r, [prAt(head)], onRemote(head)).deps)).status, "failed");
 assert.equal((await reconcilePushByRemote(r, "push1", reconcileDeps(r, [prAt(head)], { kind: "unreadable", reason: "timeout" }).deps)).status, "uncertain");
});
test("R1: failed por lectura stale, retry con la API ya fresca: el PR ya tiene el HEAD pedido y el push se confirma sin empujar", async () => {
 const r = pushing(), p = pushPorts(r); const result = await pushPostPrCorrection(r, "push1", { ...p, currentPr: async () => prAt(nextHead) });
 assert.equal(result.status, "confirmed"); assert.equal(p.runner.commands.filter(c => c.args.includes("push")).length, 0, "no empuja"); assert.equal(p.claims(), 1, "reclama para poder cerrar");
});
test("R2/hueco a: un push pending sin pushRequest se cierra como failed; con request no se toca", async () => {
 const r = pushing(); const out = closeUnclaimedPush(r, "push1", "HEAD remoto ajeno", at); assert.equal(out.lifecycle.status, "enabled");
 const closed = out.lifecycle.status === "enabled" ? out.lifecycle.operations.find(o => o.id === "push1") : undefined; assert.equal(closed?.status === "confirmed" && closed.receipt.outcome, "failed");
 assert.match(out.activity, /HEAD remoto ajeno/); const claimed = await pushedButUnseen(); assert.throws(() => closeUnclaimedPush(claimed.r, "push1", "x", at), /pushRequest|reclamó/i);
});
test("ref remoto: ls-remote con el mismo transporte privado y destino fijo; una sola línea exacta, ausente o ilegible", async () => {
 const request = { branch: "feat/work", head: nextHead }; const checkout = { root: "/fixture", commonDir: "/fixture/.git", branch: "feat/work", baseCommit: base }, destination = `https://github.com/${repo}.git`;
 const run = (stdout: string, code = 0) => { const runner = fakeRunner((_c, args) => args.includes("ls-remote") ? { code, stdout } : {}); return { runner, read: () => readRemoteBranchHead(checkout, destination, request, runner, AbortSignal.timeout(5000)) }; };
 const ok = run(`${head}\trefs/heads/feat/work\n${nextHead}\trefs/heads/other/refs/heads/feat/work\n`); assert.deepEqual(await ok.read(), { kind: "sha", sha: head });
 const call = ok.runner.commands.find(c => c.args.includes("ls-remote")); assert.ok(call); assert.ok(call.args.includes(destination) && call.args.includes("refs/heads/feat/work")); assert.ok(!call.args.some(a => a.startsWith("+") || a === "--force" || a === "push"));
 assert.equal(call.env?.GIT_CONFIG_NOSYSTEM, "1"); assert.ok(call.args.includes("credential.helper=!gh auth git-credential"));
 assert.deepEqual(await run("").read(), { kind: "absent" }); assert.equal((await run("", 128).read()).kind, "unreadable"); assert.equal((await run("basura\n").read()).kind, "unreadable");
});

// #122: cada ronda pasa el PR a un HEAD nuevo y los hallazgos se leen contra el sujeto actual. Lo resuelto en el HEAD
// anterior se arrastra al verificar la ronda; si no, tras el push de la ronda 2 lo corregido en la 1 volvía a «quedan».
const thirdHead = "9".repeat(40), thirdFingerprint = "8".repeat(64);
const third = () => ({ ...subject(), id: "subject3", headSha: thirdHead, contentHash: thirdFingerprint });
function enabledOf(r: WorkflowV2) { assert.ok(r.lifecycle.status === "enabled"); return r.lifecycle; }
/** El push de la ronda verificada, como lo deja el host: reserva, request reclamado y el PR ya en el HEAD nuevo. */
function pushRound(r: WorkflowV2, n: number): WorkflowV2 {
 const s = enabledOf(r), round = s.corrections?.at(-1); assert.ok(round?.status === "verified");
 const before = s.subjects.find(x => x.id === round.subjectId); assert.ok(before); const id = `push${n}`, correlationId = `${id}-correlation`;
 const lifecycle = life.reserveLifecycleOperation(s, { id, key: id, kind: "push", subjectId: round.newSubjectId, targetId: null, correlationId, retryOf: null }, { id: `${id}-decision`, kind: "push", subjectId: round.newSubjectId, targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
 const op = lifecycle.operations.find(o => o.id === id); assert.ok(op);
 op.pushRequest = { repo, pr: 42, branch: "feat/work", base: "main", beforeHead: before.headSha, head: round.head, fingerprint: round.fingerprint, correctionId: round.operationId, correlationId };
 return acceptCorrectionPush({ ...r, lifecycle }, id, prAt(round.head), at);
}
/** Review local confirmada sobre el sujeto actual; cada hallazgo es una entrada nueva del ledger (su clave lleva la operación). */
function reviewAgain(r: WorkflowV2, n: number, findings: string[]): WorkflowV2 {
 const s = enabledOf(r), subjectId = s.currentSubject, id = `review${n}`, correlationId = `${id}-correlation`; assert.ok(subjectId);
 let lifecycle = life.reserveLifecycleOperation(s, { id, key: id, kind: "review", subjectId, targetId: null, correlationId, retryOf: null }, { id: `${id}-decision`, kind: "review", subjectId, targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
 lifecycle = life.confirmLifecycleOperation(lifecycle, { operationId: id, correlationId, subjectId, targetId: null, verifiedSubjectId: subjectId, externalId: `${id}:1`, outcome: "succeeded", at });
 for (const finding of findings) lifecycle = life.ingestLifecycleFinding(lifecycle, { id: finding, provider: "local", externalId: finding, operationId: id, subjectId, text: `Hallazgo ${finding}`, severity: "medium", resolved: false, outdated: false, at });
 return { ...r, lifecycle };
}
function dispose(r: WorkflowV2, findingId: string, status: "accepted" | "deferred" | "human-required", reason: string): WorkflowV2 {
 const s = enabledOf(r), f = s.ledger.find(x => x.id === findingId), o = f?.observations.at(-1); assert.ok(o && s.currentSubject);
 return { ...r, lifecycle: life.disposeLifecycleFinding(s, { findingId, subjectId: s.currentSubject, observationHash: o.hash, status, evidenceIds: [], reason, at }) };
}
/** Ronda 2 sobre subject2: agrupa F2 (u otros), corrige con TDD y todos los D y la verifica sobre subject3. */
function secondRound(start: WorkflowV2, findingIds = ["F2"]): WorkflowV2 {
 let r = preparePostPrCorrection(start, { operationId: "correction2", findingIds, scope: { source: "person", scopeHash: recipeApprovalHash(start), withinScope: true, risk: "low" }, at });
 const s = enabledOf(r);
 const lifecycle = life.reserveLifecycleOperation(s, { id: "correction2", key: "correction2", kind: "correction", subjectId: "subject2", targetId: null, correlationId: "correction2-correlation", retryOf: null }, { id: "correction2-decision", kind: "correction", subjectId: "subject2", targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
 r = activatePostPrCorrection({ ...r, lifecycle }, "correction2", at); const step = r.steps.at(-1); assert.ok(step);
 r = send(r, { type: "step_started", id: step.id });
 r = send(r, { type: "evidence", evidence: evidence("red", "round2-red", step.id, nextHead, thirdFingerprint) }); r = send(r, { type: "evidence", evidence: evidence("green", "round2-green", step.id, nextHead, thirdFingerprint) });
 r = send(r, { type: "step_completed", id: step.id, commit: thirdHead, fingerprint: thirdFingerprint });
 r = send(r, { type: "evidence", evidence: evidence("verification", "round2-verification", null, thirdHead, thirdFingerprint) }); r = send(r, { type: "verified", fingerprint: thirdFingerprint });
 return verifyPostPrCorrection(r, "correction2", third(), { clean: true, ancestor: true }, at);
}
const roundOne = (start = reviewing()) => verifyPostPrCorrection(verified(start), "correction1", corrected(), { clean: true, ancestor: true }, at);
/** Los cuatro lectores de «qué queda»: /omi-work fix, Al rendirse, Land y el selector de continuidad (este, aparte). */
function open(r: WorkflowV2) { const s = enabledOf(r); return { openFindings: openFindings(s).map(f => f.id), pending: pending(s).map(f => f.id), blocks: life.lifecycleFindingBlocks(s) }; }

test("#122: lo corregido en la ronda 1 sigue resuelto después del push de la ronda 2", () => {
 let r = pushRound(roundOne(), 1);
 r = dispose(reviewAgain(r, 2, ["F2"]), "F2", "accepted", "validado");
 r = secondRound(r);
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] }, "al verificar la ronda 2");
 r = reviewAgain(pushRound(r, 2), 3, []);
 const s = enabledOf(r); assert.equal(s.currentSubject, "subject3");
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] }, "tras el push de la ronda 2 y su Review");
 // El selector lee lo mismo: sin nada abierto, la Review vacía del HEAD nuevo lleva a Land (manual por defecto), no a fix.
 assert.deepEqual(selectLifecycleContinuation({ workflow: r, config: null, trigger: "advance", reviewObserved: { operationId: "review3", subjectId: "subject3" } }), { kind: "pause", reason: "manual", stage: "land" });
 // El arrastre: corregido en el HEAD nuevo con la verificación de esta ronda (los D pasaron sobre él), y lo dice.
 const carried = s.ledger.find(f => f.id === "F1")?.dispositions.at(-1); assert.ok(carried);
 assert.deepEqual([carried.status, carried.subjectId, carried.evidenceIds], ["corrected", "subject3", ["verification:correction2"]]); assert.match(carried.reason, /Arrastre/);
 assert.equal(s.ledger.find(f => f.id === "F2")?.dispositions.at(-1)?.reason, "TDD y todos los D verificados sobre el commit de corrección", "lo corregido en la ronda no es arrastre");
});

test("#122: un hallazgo diferido sigue diferido, tal cual, después de verificar y pushear la corrección", () => {
 const reason = "Al rendirse = seguir: se agotaron las rondas de corrección; queda anotado en el PR";
 let start = reviewing();
 start = { ...start, lifecycle: life.ingestLifecycleFinding(enabledOf(start), { id: "F0", provider: "local", externalId: "F0", operationId: "review", subjectId: "subject", text: "Renombrar la variable", severity: "low", resolved: false, outdated: false, at }) };
 start = dispose(start, "F0", "deferred", reason);
 const r = roundOne(start);
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] }, "al verificar");
 assert.deepEqual(open(pushRound(r, 1)), { openFindings: [], pending: [], blocks: [] }, "tras el push");
 const kept = enabledOf(r).ledger.find(f => f.id === "F0")?.dispositions.at(-1); assert.ok(kept);
 assert.deepEqual([kept.status, kept.subjectId, kept.evidenceIds, kept.reason], ["deferred", "subject2", [], reason]);
});

// El corrector responde por cada hallazgo de la ronda (corrected o refuted con motivo). Sólo lo declarado corregido queda
// corregido; lo refutado queda diferido y a la vista, y un critical (o sin severidad) refutado espera a una persona.
type Severity = "low" | "medium" | "high" | "critical" | "unknown";
/** reviewing() más F2 con la severidad pedida, aceptado para corregir. */
function withSecond(severity: Severity, start = reviewing()): WorkflowV2 {
 let s = life.ingestLifecycleFinding(enabledOf(start), { id: "F2", provider: "local", externalId: "F2", operationId: "review", subjectId: "subject", text: "Validar el null de app.ts", severity, resolved: false, outdated: false, at });
 s = life.disposeLifecycleFinding(s, { findingId: "F2", subjectId: "subject", observationHash: s.ledger.find(f => f.id === "F2")!.observations[0]!.hash, status: "accepted", evidenceIds: [], reason: "validado", at });
 return { ...start, lifecycle: s };
}
/** La ronda 1 con F1 y F2, en coding. */
function codingBoth(severity: Severity): WorkflowV2 {
 const start = withSecond(severity), r = preparePostPrCorrection(start, { ...proposal(start), findingIds: ["F1", "F2"] });
 const lifecycle = life.reserveLifecycleOperation(enabledOf(r), { id: "correction1", key: "correction1", kind: "correction", subjectId: "subject", targetId: null, correlationId: "correction-correlation", retryOf: null }, { id: "correction-decision", kind: "correction", subjectId: "subject", targetId: null, configHash: pin().accepted.blockHash, source: "person", at }, "process", at);
 return activatePostPrCorrection({ ...r, lifecycle }, "correction1", at);
}
/** La ronda con F1 y F2 corregida con TDD y todos los D; `declared` es lo que dijo el corrector en verified. */
function roundWith(severity: Severity, declared?: DeclaredFinding[], giveUp?: GiveUpRule): WorkflowV2 {
 let r = codingBoth(severity); const step = r.steps.at(-1); assert.ok(step);
 r = send(r, { type: "step_started", id: step.id });
 r = send(r, { type: "evidence", evidence: evidence("red", "post-red", step.id, head, nextFingerprint) }); r = send(r, { type: "evidence", evidence: evidence("green", "post-green", step.id, head, nextFingerprint) });
 r = send(r, { type: "step_completed", id: step.id, commit: nextHead, fingerprint: nextFingerprint });
 r = send(r, { type: "evidence", evidence: evidence("verification", "post-verification", null, nextHead, nextFingerprint) });
 if (declared) r = declarePostPrCorrection(r, "correction1", declared);
 r = send(r, { type: "verified", fingerprint: nextFingerprint });
 return verifyPostPrCorrection(r, "correction1", corrected(), { clean: true, ancestor: true }, at, giveUp);
}
const MOTIVO = "app.ts:3 ya valida el null antes de llamar";
const lastOf = (r: WorkflowV2, id: string) => enabledOf(r).ledger.find(f => f.id === id)?.dispositions.at(-1);

const rules = (dudas: ProcessRules["dudas"], rendirse: GiveUpRule): ProcessRules => ({ dudas, rendirse, incierta: "frenar", intentos: null });
/** La refutación nunca deja pasar más que Al rendirse al rendirse: con frenar (o sin regla) espera a una persona; con seguir*,
 * un critical o sin severidad también. Sólo el resto queda diferido. */
const heldByPerson = (giveUp: GiveUpRule | undefined, severity: Severity) => giveUp === undefined || giveUp === "frenar" || severity === "critical" || severity === "unknown";
for (const giveUp of [undefined, "frenar", "seguir_salvo_security", "seguir"] as const) for (const severity of ["medium", "high", "critical", "unknown"] as const) {
 const expected = heldByPerson(giveUp, severity) ? "human-required" : "deferred";
 test(`ronda que corrige 1 de 2 con Al rendirse = ${giveUp ?? "sin regla"}: el ${severity} refutado queda ${expected}, con su motivo; el otro, corregido`, () => {
  const r = roundWith(severity, [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted", reason: MOTIVO }], giveUp);
  const f1 = lastOf(r, "F1"), f2 = lastOf(r, "F2"); assert.ok(f1 && f2);
  assert.deepEqual([f1.status, f1.subjectId, f1.evidenceIds], ["corrected", "subject2", ["verification:correction1"]]);
  assert.deepEqual([f2.status, f2.subjectId, f2.evidenceIds], [expected, "subject2", []]);
  assert.match(f2.reason, /Refutado por el corrector/); assert.ok(f2.reason.includes(MOTIVO), "el motivo del corrector queda en la disposición");
  assert.doesNotMatch(f2.reason, /anotado en el PR|frena Land/, "no afirma lo que puede no ser cierto");
  assert.ok(!enabledOf(r).ledger.find(f => f.id === "F2")?.dispositions.some(d => d.status === "corrected" || d.status === "refuted-with-evidence"), "refutar nunca es corregido ni evidencia");
  assert.deepEqual(open(r).blocks, expected === "deferred" ? [] : ["F2: pendiente, requiere humano o disposición obsoleta"], "Land exige que no haya bloqueos de hallazgos");
  assert.deepEqual(enabledOf(r).corrections?.at(-1)?.declared, [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted", reason: MOTIVO }]);
 });
}

for (const severity of ["critical", "unknown"] as const) test(`un ${severity} refutado espera a una persona: human-required, frena Land y la cadena pausa también con Dudas = decidir`, () => {
 const r = roundWith(severity, [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted", reason: MOTIVO }], "seguir_salvo_security");
 const f2 = lastOf(r, "F2"); assert.ok(f2);
 assert.deepEqual([f2.status, f2.subjectId, f2.evidenceIds], ["human-required", "subject2", []]); assert.ok(f2.reason.includes(MOTIVO));
 assert.deepEqual(open(r).blocks, ["F2: pendiente, requiere humano o disposición obsoleta"], "Land exige que no haya bloqueos de hallazgos");
 const reviewed = reviewAgain(pushRound(r, 1), 2, []);
 assert.deepEqual(open(reviewed).blocks, ["F2: pendiente, requiere humano o disposición obsoleta"], "tras el push sigue frenando");
 assert.deepEqual(selectLifecycleContinuation({ workflow: reviewed, config: null, trigger: "advance", reviewObserved: { operationId: "review2", subjectId: "subject2" } }), { kind: "pause", reason: "human-required" });
 // OMI no decide sola volver a corregir lo que su corrector acaba de refutar: ni con decidir ni con decidir_tras_receta.
 for (const dudas of ["decidir", "decidir_tras_receta"] as const) assert.deepEqual(selectLifecycleContinuation({ workflow: reviewed, config: null, trigger: "advance", reviewObserved: { operationId: "review2", subjectId: "subject2" }, rules: rules(dudas, "seguir_salvo_security") }), { kind: "pause", reason: "human-required" }, dudas);
});

test("estado guardado sin la declaración (versión anterior): la ronda cierra como hoy, con todos corregidos", () => {
 const r = roundWith("critical");
 assert.equal(enabledOf(r).corrections?.at(-1)?.declared, undefined);
 for (const id of ["F1", "F2"]) assert.deepEqual([lastOf(r, id)?.status, lastOf(r, id)?.evidenceIds], ["corrected", ["verification:correction1"]], id);
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] });
});

test("tras el push, lo refutado no se reabre: la ronda siguiente agrupa sólo lo nuevo y lo arrastra diferido", () => {
 let r = roundWith("medium", [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted", reason: MOTIVO }], "seguir");
 r = reviewAgain(pushRound(r, 1), 2, ["F3"]);
 assert.deepEqual(open(r).pending, ["F3"], "F2 refutado no vuelve a la ronda");
 r = secondRound(dispose(r, "F3", "accepted", "validado"), ["F3"]);
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] });
 const carried = lastOf(r, "F2"); assert.ok(carried);
 assert.deepEqual([carried.status, carried.subjectId], ["deferred", "subject3"]); assert.ok(carried.reason.includes(MOTIVO), "se arrastra con su motivo");
 assert.deepEqual(open(reviewAgain(pushRound(r, 2), 3, [])).pending, [], "ni tras el push de la ronda 2");
});

test("la declaración cubre cada hallazgo de la ronda una vez y refuted lleva motivo; si no, el reducer y el estado la rechazan", () => {
 const r = codingBoth("medium");
 for (const bad of [[{ id: "F1", disposition: "corrected" }], [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "corrected" }, { id: "F9", disposition: "corrected" }],
  [{ id: "F1", disposition: "corrected" }, { id: "F1", disposition: "corrected" }, { id: "F2", disposition: "corrected" }], [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted" }]] as DeclaredFinding[][]) {
  assert.throws(() => declarePostPrCorrection(r, "correction1", bad), /declar|ronda/, JSON.stringify(bad));
  const round = enabledOf(r).corrections?.at(-1); assert.ok(round);
  assert.throws(() => parseWorkflow(JSON.stringify({ ...r, lifecycle: { ...enabledOf(r), corrections: [{ ...round, declared: bad }] } })), /declar/, `estado: ${JSON.stringify(bad)}`);
 }
 assert.throws(() => declarePostPrCorrection(roundWith("medium"), "correction1", [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "corrected" }]), /ronda/, "sólo en una ronda en coding");
});

// Refutar todo no deja cambios que commitear: la ronda cierra sin HEAD nuevo, sin push y sin operación abierta.
test("refutar todo cierra la ronda en el HEAD actual, sin push ni operación abierta, y la cadena sigue", () => {
 const all: DeclaredFinding[] = [{ id: "F1", disposition: "refuted", reason: "No aplica: es texto de un log" }, { id: "F2", disposition: "refuted", reason: MOTIVO }];
 const r = closeRefutedPostPrCorrection(declarePostPrCorrection(codingBoth("medium"), "correction1", all), "correction1", { head, fingerprint, clean: true }, at, "seguir_salvo_security"), s = enabledOf(r);
 const round = s.corrections?.at(-1); assert.ok(round?.status === "verified");
 assert.deepEqual([round.head, round.newSubjectId, round.declared], [head, "subject", all], "verificada sobre el mismo HEAD: sin HEAD nuevo");
 assert.equal(s.currentSubject, "subject"); assert.equal(r.pullRequest?.head, head);
 const op = s.operations.find(o => o.id === "correction1"); assert.ok(op?.status === "confirmed" && op.receipt.outcome === "succeeded");
 assert.ok(!s.operations.some(o => o.status !== "confirmed"), "ninguna operación abierta");
 assert.ok(!s.operations.some(o => o.kind === "push"), "no pide push de un HEAD que no cambió");
 assert.equal(s.budget.roundsUsed, 1, "la ronda cuenta");
 assert.deepEqual([r.phase, s.stage, r.status], ["review", "review", "active"]);
 assert.ok(r.steps.every(step => step.status === "done"), "el C de la ronda queda cerrado");
 assert.equal(currentCorrection(r), undefined, "no queda corrección en curso");
 for (const id of ["F1", "F2"]) assert.deepEqual([lastOf(r, id)?.status, lastOf(r, id)?.subjectId], ["deferred", "subject"], id);
 assert.deepEqual(open(r), { openFindings: [], pending: [], blocks: [] });
 assert.deepEqual(selectLifecycleContinuation({ workflow: r, config: null, trigger: "advance", reviewObserved: { operationId: "review", subjectId: "subject" } }), { kind: "pause", reason: "manual", stage: "land" }, "sigue a Land, no a push");
 // Otra ronda sobre el mismo HEAD sería el mismo efecto ya confirmado: se rechaza diciendo qué hacer, no como un efecto incierto.
 const again = { ...r, lifecycle: life.ingestLifecycleFinding(s, { id: "F4", provider: "local", externalId: "F4", operationId: "review", subjectId: "subject", text: "Otro", severity: "medium", resolved: false, outdated: false, at }) };
 assert.throws(() => preparePostPrCorrection(dispose(again, "F4", "accepted", "validado"), { ...proposal(again), operationId: "correction2", findingIds: ["F4"] }), (error: Error) => /mismo HEAD/.test(error.message) && /\/omi-work stop/.test(error.message) && !/incierto|duplicado/.test(error.message));
 // Un critical refutado sin commit también espera a una persona.
 const held = closeRefutedPostPrCorrection(declarePostPrCorrection(codingBoth("critical"), "correction1", all), "correction1", { head, fingerprint, clean: true }, at, "seguir_salvo_security");
 assert.equal(lastOf(held, "F2")?.status, "human-required");
 for (const input of [{}, { rules: rules("decidir", "seguir") }, { rules: rules("decidir_tras_receta", "seguir_salvo_security") }]) assert.deepEqual(selectLifecycleContinuation({ workflow: held, config: null, trigger: "advance", reviewObserved: { operationId: "review", subjectId: "subject" }, ...input }), { kind: "pause", reason: "human-required" }, JSON.stringify(input));
 // Con frenar (o sin regla legible), refutar todo deja todo esperando a una persona, también un medium.
 for (const giveUp of [undefined, "frenar"] as const) {
  const stopped = closeRefutedPostPrCorrection(declarePostPrCorrection(codingBoth("medium"), "correction1", all), "correction1", { head, fingerprint, clean: true }, at, giveUp);
  assert.deepEqual(["F1", "F2"].map(id => lastOf(stopped, id)?.status), ["human-required", "human-required"], giveUp ?? "sin regla");
 }
});

/** La config del pin vigente con otros topes. Sólo para el selector, que es puro: no revalida el estado. */
function withLimits(r: WorkflowV2, limits: { maxRounds?: number; maxAttempts?: number }): WorkflowV2 {
 const copy = structuredClone(r), s = enabledOf(copy), block = s.pins.find(p => p.accepted.blockHash === s.pinHash)?.accepted.block; assert.ok(block);
 if (limits.maxRounds !== undefined) block.corrections.maxRounds = limits.maxRounds;
 if (limits.maxAttempts !== undefined) block.budget.maxAttempts = limits.maxAttempts;
 return copy;
}
test("sin rondas, un refutado que espera a una persona pausa aunque Al rendirse = seguir; sin presupuesto rige la regla de siempre", () => {
 const all: DeclaredFinding[] = [{ id: "F1", disposition: "refuted", reason: "No aplica" }, { id: "F2", disposition: "refuted", reason: MOTIVO }];
 const held = closeRefutedPostPrCorrection(declarePostPrCorrection(codingBoth("critical"), "correction1", all), "correction1", { head, fingerprint, clean: true }, at, "seguir");
 const observed = { operationId: "review", subjectId: "subject" }, decide = rules("decidir", "seguir");
 // Rondas agotadas: el give-up de Al rendirse = seguir ya no se alcanza solo; espera a una persona.
 assert.deepEqual(selectLifecycleContinuation({ workflow: withLimits(held, { maxRounds: 1 }), config: null, trigger: "advance", reviewObserved: observed, rules: decide }), { kind: "pause", reason: "human-required" });
 // El mismo human-required, pero de la Review (no refutado por el corrector): la regla existente se rinde y sigue a Land.
 const fromReview = dispose(reviewing(), "F1", "human-required", "La Review pidió una persona");
 assert.deepEqual(selectLifecycleContinuation({ workflow: withLimits(fromReview, { maxRounds: 0 }), config: null, trigger: "advance", reviewObserved: observed, rules: decide }), { kind: "give-up", reason: "rounds-exhausted", stage: "land" });
 // Presupuesto agotado: Al rendirse = seguir se rinde como siempre, también con lo refutado (esa regla no cambia).
 assert.deepEqual(selectLifecycleContinuation({ workflow: withLimits(held, { maxAttempts: 2 }), config: null, trigger: "advance", reviewObserved: observed, rules: decide }), { kind: "give-up", reason: "budget-exhausted", stage: "land" });
 assert.deepEqual(selectLifecycleContinuation({ workflow: withLimits(held, { maxAttempts: 2 }), config: null, trigger: "advance", reviewObserved: observed, rules: rules("decidir", "frenar") }), { kind: "pause", reason: "budget-exhausted" });
});

test("cerrar sin commit exige todo refutado, el checkout limpio en el HEAD del PR y el C sin commit", () => {
 const all: DeclaredFinding[] = [{ id: "F1", disposition: "refuted", reason: "No aplica" }, { id: "F2", disposition: "refuted", reason: MOTIVO }];
 const declared = declarePostPrCorrection(codingBoth("medium"), "correction1", all);
 assert.throws(() => closeRefutedPostPrCorrection(declared, "correction1", { head: nextHead, fingerprint: nextFingerprint, clean: true }, at), /HEAD/);
 assert.throws(() => closeRefutedPostPrCorrection(declared, "correction1", { head, fingerprint, clean: false }, at), /limpio/);
 const partial = declarePostPrCorrection(codingBoth("medium"), "correction1", [{ id: "F1", disposition: "corrected" }, { id: "F2", disposition: "refuted", reason: MOTIVO }]);
 assert.throws(() => closeRefutedPostPrCorrection(partial, "correction1", { head, fingerprint, clean: true }, at), /refut/);
 assert.throws(() => closeRefutedPostPrCorrection(codingBoth("medium"), "correction1", { head, fingerprint, clean: true }, at), /refut/, "sin declaración no cierra");
});

test("#122: no se arrastra lo que no estaba resuelto en el HEAD del que parte la ronda", () => {
 let start = reviewing();
 start = { ...start, lifecycle: life.ingestLifecycleFinding(enabledOf(start), { id: "F0", provider: "local", externalId: "F0", operationId: "review", subjectId: "subject", text: "Pide una persona", severity: "high", resolved: false, outdated: false, at }) };
 start = dispose(start, "F0", "accepted", "validado pero fuera de la ronda");
 const r = roundOne(start), f0 = enabledOf(r).ledger.find(f => f.id === "F0"); assert.ok(f0);
 assert.deepEqual(f0.dispositions.map(d => [d.status, d.subjectId]), [["accepted", "subject"]]);
 assert.deepEqual(open(r).pending, ["F0"], "sigue pendiente en el HEAD nuevo");
});
