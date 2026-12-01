// #115 · versión previa de un destino GHA para el rollback, capturada antes del efecto de Ship. Sin red: puertos falsos.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow, recipeApprovalHash } from "../src/harness/state.ts";
import { sourceHash, type Plan, type WorkflowV2 } from "../src/harness/model.ts";
import { defaultLifecycleConfig, defaultLifecycleTarget, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import * as life from "../src/harness/lifecycle-state.ts";
import { acceptObservedMerge, landAuthorityHash, prepareLand } from "../src/harness/lifecycle-land.ts";
import { recordShipVerification } from "../src/harness/ship-state.ts";
import { recordRecoveryBaseline, recoveryPlan } from "../src/harness/lifecycle-recovery.ts";
import { shipRecoveryStep } from "../src/harness/ship-recovery-step.ts";
import { captureGhaRecoveryBaseline } from "../src/harness/gha-rollback-baseline.ts";

const repo = "acme/tienda", at = "2026-01-01T00:00:00Z", base = "a".repeat(40), head = "b".repeat(40), merge = "c".repeat(40), previous = "d".repeat(40), fp = "9".repeat(64), nonce = "12345678-1234-4234-8234-123456789abc";
const wf = { id: 9, path: ".github/workflows/ship.yml", ref: "main", sha: "e".repeat(40) };
type Merge = "squash" | "merge" | "rebase" | "external";
/** Merge del PR #42 (por la operación Land de OMI con ese método, o externo) y la operación ship reservada, sin efecto todavía. */
function pending(options: { merge?: Merge; action?: "rollback" | "stop"; health?: boolean } = {}): WorkflowV2 {
	const target = defaultLifecycleTarget({ id: "delivery", mode: "auto", timeoutSeconds: 60, onFailure: { action: options.action ?? "rollback", mode: "auto" },
		provider: { kind: "gha", workflow: "ship.yml", ref: "main", mode: "dispatch", contract: "omi-ship-v1", rollback: { workflow: "rollback.yml", ref: "main", contract: "omi-ship-v1" } },
		evidence: { kind: "receipt", ...(options.health === false ? {} : { health: { path: "/health", status: 200 } }) } }); assert.ok("target" in target);
	const method = options.merge ?? "squash", block = defaultLifecycleConfig(repo, "main"); block.ship = { status: "configured", targets: [target.target] }; if (method !== "external") block.land.method = method;
	const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "tienda", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } };
	let s = life.initializeLifecycle({ workflowId: "root", issue: 42, repo }, pin);
	s = life.bindLifecycleSubject(s, { id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: fp, mergedSha: null }, { id: "adopt", source: "person", at });
	s = life.reserveLifecycleOperation(s, { id: "review1", key: "r1", kind: "review", subjectId: "subject", targetId: null, correlationId: "review1", retryOf: null }, { id: "review-decision", kind: "review", subjectId: "subject", targetId: null, configHash: pin.accepted.blockHash, source: "person", at }, "process", at);
	s = life.confirmLifecycleOperation(s, { operationId: "review1", correlationId: "review1", subjectId: "subject", targetId: null, externalId: "review1", verifiedSubjectId: "subject", outcome: "succeeded", at });
	s.approvals.push({ id: "local-review", subjectId: "subject", provider: "local", reviewer: "fixture/reviewer", state: "approved", externalId: "review1", at });
	let state = createWorkflow({ number: 42, title: "Change", body: "Scope", url: `https://github.com/${repo}/issues/42`, hash: sourceHash("Change", "Scope") }, { root: "/fixture", commonDir: "/fixture/.git", branch: "feat/work", baseCommit: base }, "root", at);
	const plan: Plan = { classification: { type: "fix", size: "small", risk: "low", riskAreas: [], causeKnown: true }, objective: "Objective", approach: "Fix", scope: ["app"], outOfScope: ["infra"], cases: [{ id: "D1", description: "works", command: "npm test" }], lenses: [], executor: { mode: "inline", writers: 0 } };
	state.recipe = { ...plan, route: "direct" }; state.approval = { sourceHash: state.source.hash, recipeHash: recipeApprovalHash(state), at }; state.phase = "review"; state.lifecycle = s;
	state.publication = { status: "opened", head, url: `https://github.com/${repo}/pull/42`, number: 42 }; state.pullRequest = { number: 42, url: state.publication.url, head, branch: "feat/work", base: "main", ownership: "adopted" };
	state.steps = [{ id: "C1", title: "Change", cases: ["D1"], status: "done", red: "red", green: "green", commit: head }];
	if (method !== "external") {
		const pull = { number: 42, state: "open", draft: false, merged: false, merge_commit_sha: null, mergeable: true, mergeable_state: "clean", user: { login: "author" }, head: { sha: head, ref: "feat/work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } } };
		const facts = { complete: true, localVerified: true, baseUpToDate: true, reviewerPermissions: [{ login: "ada", permission: "write" }], repo, number: 42, headSha: head, baseSha: base, contentHash: fp, pull, checkState: "success",
			checks: [{ id: 101, context: "cierre", appId: 1, source: "check-run", state: "success" }], findings: [], problems: [], reviews: [{ id: 123, user: { login: "ada" }, state: "APPROVED", commit_id: head, submitted_at: at, body: "" }],
			protection: { status: "known", requiredChecks: [{ context: "cierre", appId: 1 }], requiredReviewCount: 1, constraints: new Array<string>(), allowedMethods: ["squash", "merge", "rebase"], actorCanPush: true } };
		state = prepareLand(state, facts, { risk: "low", source: "policy", authorityHash: landAuthorityHash(state), scopeHash: recipeApprovalHash(state) }, at);
		assert.ok(state.lifecycle.status === "enabled"); const ready = state.lifecycle.ready; assert.ok(ready);
		state.lifecycle = life.reserveLifecycleOperation(state.lifecycle, { id: "land1", key: "land1", kind: "land", subjectId: "subject", targetId: null, correlationId: "land1", retryOf: null }, { id: "land-decision", kind: "land", subjectId: "subject", targetId: null, configHash: state.lifecycle.pinHash, source: "person", effectHash: ready.hash, at }, "process", at);
		const op = state.lifecycle.operations.find(o => o.id === "land1"); assert.ok(op);
		op.landRequest = { repo, pr: 42, subjectId: "subject", headSha: head, baseSha: base, branch: "feat/work", base: "main", method, snapshotHash: ready.hash, configHash: state.lifecycle.pinHash, correlationId: "land1" };
		state.lifecycle = life.confirmLifecycleOperation(state.lifecycle, { operationId: "land1", correlationId: "land1", subjectId: "subject", targetId: null, externalId: `merge:42:${head}`, outcome: "succeeded", verifiedSubjectId: "subject", at });
	}
	state = acceptObservedMerge(state, { number: 42, state: "closed", draft: false, merged: true, merge_commit_sha: merge, merged_at: at, head: { sha: head, ref: "feat/work", repo: { full_name: repo } }, base: { sha: base, ref: "main", repo: { full_name: repo } } }, method === "external" ? { source: "external", at } : { source: "operation", operationId: "land1", at });
	assert.ok(state.lifecycle.status === "enabled"); const id = state.lifecycle.currentSubject; assert.ok(id);
	state.lifecycle = life.reserveLifecycleOperation(state.lifecycle, { id: "ship1", key: "ship1", kind: "ship", subjectId: id, targetId: "delivery", correlationId: nonce, retryOf: null }, { id: "ship-decision", kind: "ship", subjectId: id, targetId: "delivery", configHash: state.lifecycle.pinHash, source: "person", at }, "process", at);
	return state;
}
const run = (id: number, sha: string, createdAt: string, extra: Record<string, unknown> = {}) => ({ id, workflow_id: wf.id, path: wf.path, head_sha: sha, head_branch: "main", event: "workflow_dispatch", display_title: `omi-ship-v1 delivery 0000000${id}-prev-4000-8000-000000000000`, run_attempt: 1, status: "completed", conclusion: "success", created_at: createdAt, repository: { full_name: repo }, ...extra });
function ports(options: { runs?: unknown[]; parent?: string | null; probes?: { health: string; version: string } | null; ancestor?: boolean } = {}) {
	const calls = { probes: [] as unknown[], parents: 0 };
	return { calls, deps: { signal: AbortSignal.timeout(5000), workflow: async () => wf, listRuns: async () => options.runs ?? [], containsCommit: async () => options.ancestor ?? true,
		...(options.probes === null ? {} : { verifyProbes: async (expected: unknown) => { calls.probes.push(expected); return options.probes ?? { health: "pass", version: "not-configured" }; } }),
		firstParent: async () => { calls.parents++; return options.parent === undefined ? previous : options.parent; } } };
}

test("la previa es el head SHA del último deploy exitoso anterior al merge; sirve para el rollback y no para entregar", async () => {
	const runs = [run(5, "1".repeat(40), "2025-12-31T23:59:30Z", { conclusion: "failure" }), run(6, "2".repeat(40), "2026-01-01T00:01:00Z"), run(7, "3".repeat(40), "2025-12-31T23:59:40Z", { display_title: "otra cosa" }),
		run(8, "4".repeat(40), "2025-12-31T23:59:00Z", { display_title: "omi-ship-v1 rollback delivery 00000008-prev-4000-8000-000000000000" }), run(3, "5".repeat(40), "2025-12-31T23:55:00Z"), run(4, previous, "2025-12-31T23:58:00Z")];
	const state = pending(), { deps, calls } = ports({ runs }), captured = await captureGhaRecoveryBaseline(state, "ship1", deps, at);
	assert.equal(captured.state, "ready", captured.state === "unavailable" ? captured.reason : "");
	assert.ok(captured.state === "ready");
	const b = captured.baseline;
	assert.equal(b.previousCommitSha, previous, "el más reciente exitoso, antes del merge, de este destino"); assert.equal(b.previousVersion, previous, "el contrato del rollback usa el SHA como versión");
	assert.equal(b.deploymentId, "run:4"); assert.equal(b.beforeOperationId, "ship1"); assert.equal(b.integratedSha, merge); assert.match(b.evidenceHash, /^[a-f0-9]{64}$/);
	assert.deepEqual(b.probes, { health: "pass", version: "not-configured" }); assert.equal(calls.parents, 0);
	assert.deepEqual(calls.probes, [{ targetId: "delivery", integratedSha: merge, deployedSha: previous, version: previous }]);
	let recorded = recordRecoveryBaseline(state, b);
	recorded = recordShipVerification(recorded, "ship1", { state: "failed", proof: null, reason: "health del cambio falló" }, at);
	assert.equal(recoveryPlan(recorded, "delivery:ship1:1").action, "rollback");
	const step = shipRecoveryStep(recorded, "delivery:ship1:1");
	assert.equal(step.kind, "rollback");
	if (step.kind === "rollback") {
		assert.equal(step.mode, "auto"); assert.equal(step.previousCommitSha, previous); assert.equal(step.targetId, "delivery");
		assert.match(step.description, new RegExp(previous.slice(0, 12))); assert.match(step.description, /no entrega el cambio/);
	}
});

for (const method of ["squash", "merge"] as const) test(`sin deploy previo, la previa es el primer padre del merge ${method} de OMI`, async () => {
	const { deps, calls } = ports(), captured = await captureGhaRecoveryBaseline(pending({ merge: method }), "ship1", deps, at);
	assert.ok(captured.state === "ready", captured.state === "unavailable" ? captured.reason : "");
	assert.equal(captured.baseline.previousCommitSha, previous); assert.equal(captured.baseline.deploymentId, "merge-parent"); assert.equal(calls.parents, 1);
});

const unavailable: [string, () => WorkflowV2, Parameters<typeof ports>[0], RegExp][] = [
	["merge externo: no se sabe si el padre es la previa", () => pending({ merge: "external" }), {}, /externo|rebase/],
	["merge con rebase: el padre es un commit del PR", () => pending({ merge: "rebase" }), {}, /externo|rebase/],
	["el padre no está en el checkout", () => pending(), { parent: null }, /checkout/],
	["sin verificador de health/version", () => pending(), { runs: [run(4, previous, "2025-12-31T23:58:00Z")], probes: null }, /verificador/],
	["el destino no tiene health ni version", () => pending({ health: false }), {}, /health ni version/],
	["los probes de la previa no dan pass", () => pending(), { probes: { health: "fail", version: "not-configured" } }, /pass/],
	["los probes de la previa no se saben", () => pending(), { probes: { health: "unknown", version: "not-configured" } }, /pass/],
	["la previa no es ancestro del merge", () => pending(), { ancestor: false }, /ancestro/],
	["la previa es el merge", () => pending(), { runs: [run(4, merge, "2025-12-31T23:58:00Z")], parent: merge }, /no puede ser el merge/],
	["el destino no hace rollback", () => pending({ action: "stop" }), {}, /rollback/],
	["la entrega ya empezó", () => { const s = pending(); assert.ok(s.lifecycle.status === "enabled"); const op = s.lifecycle.operations.find(o => o.id === "ship1"); assert.ok(op); op.shipRequest = { kind: "gha-receipt", repo, pr: 42, subjectId: op.subjectId, targetId: "delivery", integratedSha: merge, configHash: op.configHash, correlationId: nonce, mode: "dispatch", workflow: wf }; return s; }, {}, /antes del efecto/],
];
for (const [name, state, options, reason] of unavailable) test(`sin previa (${name}): no hay baseline y dice por qué`, async () => {
	const captured = await captureGhaRecoveryBaseline(state(), "ship1", ports(options).deps, at);
	assert.equal(captured.state, "unavailable"); assert.ok(captured.state === "unavailable"); assert.match(captured.reason, reason);
	assert.doesNotMatch(captured.reason, /^Lifecycle:/, "el motivo es para la persona");
});
