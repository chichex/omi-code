import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLifecycleConfig, checkLifecycleConfig, lifecycleHash, parseLifecycleConfig, renderLifecycleBlock } from "../src/harness/lifecycle-config.ts";
import { initializeLifecycle, bindLifecycleSubject, reserveLifecycleOperation, confirmLifecycleOperation, ingestLifecycleFinding, lifecycleFindingBlocks, disposeLifecycleFinding, registerLifecycleEvidence } from "../src/harness/lifecycle-state.ts";
import { recordLifecycleReview, type ReviewFinding } from "../src/harness/lifecycle-review-facts.ts";
import { createWorkflow } from "../src/harness/state.ts";
import { sourceHash } from "../src/harness/model.ts";
import type { ContinuityInput } from "../src/harness/lifecycle-continuity.ts";
import { unsettledHint } from "../src/harness/lifecycle-unsettled.ts";

const modulePath = "../src/harness/lifecycle-continuity.ts";
const module = await import(modulePath).catch((error: NodeJS.ErrnoException) => {
 if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
 return null;
});
// Pre-implementation fallback: behavioral mismatch instead of an import crash.
const select = (input: ContinuityInput) => module?.selectLifecycleContinuation(input) ?? { kind: "pause", reason: "not-implemented" };
const repo = "acme/app", at = "2026-01-01T00:00:00Z";
const allAuto = { entry: "auto", review: "auto", fix: "auto", land: "auto", ship: "auto" } as const;
const legacy = () => defaultLifecycleConfig(repo, "main");
const config = () => ({ ...legacy(), continuity: { ...allAuto } });
function workflow() {
 const source = { number: 81, title: "Continuity", body: "Pedido", hash: sourceHash("Continuity", "Pedido"), url: `https://github.com/${repo}/issues/81` };
 const w = createWorkflow(source, { root: "/repo", commonDir: "/repo/.git", branch: "feat/work", baseCommit: "a".repeat(40) }, "work81", at);
 return { ...w, phase: "pr" as const, publication: { status: "opened" as const, number: 82, head: "b".repeat(40), url: `https://github.com/${repo}/pull/82` } };
}
function input(): ContinuityInput {
 const w = workflow(), block = config();
 const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "perillas", author: "Ada", date: at, acceptedAt: at } };
 const lifecycle = bindLifecycleSubject(initializeLifecycle({ workflowId: w.id, issue: 81, repo }, pin), { id: "head1", repo, number: 82, branch: "feat/work", base: "main", headSha: "b".repeat(40), baseSha: "a".repeat(40), contentHash: "c".repeat(64), mergedSha: null }, { id: "adopt1", source: "publication", at });
 return { workflow: { ...w, phase: "review", lifecycle }, config: block, trigger: "advance", reviewObserved: null };
}
function enabled(i: ContinuityInput) { const s = i.workflow.lifecycle; assert.ok(s?.status === "enabled"); return s; }
function reviewed(): ContinuityInput {
 const i = input(), s = enabled(i);
 const intent = { id: "review1", key: "review1", kind: "review", subjectId: "head1", targetId: null, correlationId: "correlation1", retryOf: null };
 let next = reserveLifecycleOperation(s, intent, { id: "decision1", kind: "review", subjectId: "head1", targetId: null, configHash: s.pinHash, source: "person", at }, "owner", at);
 next = confirmLifecycleOperation(next, { operationId: "review1", correlationId: "correlation1", subjectId: "head1", targetId: null, externalId: "external1", outcome: "succeeded", verifiedSubjectId: "head1", at });
 return { ...i, workflow: { ...i.workflow, lifecycle: next }, reviewObserved: { operationId: "review1", subjectId: "head1" } };
}
function action(i: ContinuityInput, expected: string, mode = "auto", stage = expected) {
 assert.deepEqual(select(i), { kind: "action", action: expected, stage, mode });
}
function pause(i: ContinuityInput, reason: string) { assert.equal(select(i).kind, "pause"); assert.equal(select(i).reason, reason); }
function finding(i: ContinuityInput) {
 i.workflow.lifecycle = ingestLifecycleFinding(enabled(i), { id: "finding1", provider: "local", externalId: "f1", operationId: "review1", subjectId: "head1", text: "Fix error", severity: "medium", resolved: false, outdated: false, at });
}
const round = () => ({ operationId: "correction1", subjectId: "head1", findings: [], startHead: "b".repeat(40), startFingerprint: "c".repeat(64), scopeHash: "d".repeat(64), scopeSource: "person" as const, evidenceOffset: 0, reviewOffset: 0, at, stepId: "C2" });

test("continuity is optional, complete, closed and independent from effect modes", () => {
 const old = legacy(), hash = lifecycleHash(old);
 const parsed = parseLifecycleConfig(renderLifecycleBlock(old), repo);
 assert.equal(parsed.status, "valid");
 if (parsed.status === "valid") { assert.equal(parsed.hash, hash); assert.equal(Object.hasOwn(parsed.block, "continuity"), false); }
 for (const mode of ["auto", "ask", "manual"] as const) {
  const continuity = { entry: mode, review: mode, fix: mode, land: mode, ship: mode };
  const result = checkLifecycleConfig({ ...old, continuity });
  assert.ok("block" in result, `continuity ${mode} must validate`);
  if ("block" in result) { assert.deepEqual(result.block.continuity, continuity); assert.notEqual(lifecycleHash(result.block), hash); }
 }
 for (const continuity of [{}, { ...allAuto, entry: undefined }, { ...allAuto, unexpected: "auto" }, { ...allAuto, fix: "AUTO" }, null]) assert.ok("reason" in checkLifecycleConfig({ ...old, continuity }));
 for (const field of ["review", "corrections", "land"] as const) assert.ok("reason" in checkLifecycleConfig({ ...old, [field]: { ...old[field], mode: "manual" } }));
});

test("legacy stops at draft; opt-in entry needs a newly confirmed publication trigger", () => {
 const i = input(); i.workflow = workflow();
 pause({ ...i, config: legacy(), trigger: "publication-confirmed" }, "manual");
 action({ ...i, trigger: "publication-confirmed" }, "adopt", "auto", "entry");
 pause({ ...i, trigger: "advance" }, "entry-trigger-required");
 i.config = { ...config(), continuity: { ...allAuto, entry: "ask" } };
 action({ ...i, trigger: "publication-confirmed" }, "adopt", "ask", "entry");
 i.workflow.publication = { status: "none" }; pause({ ...i, trigger: "publication-confirmed" }, "publication-required");
});

// Restaurar no es un disparador: el host no llama al selector al cargar (lo cubren los tests de integración con
// session_tree). El tipo no ofrece otro trigger; agregar uno rompe el typecheck de este registro exhaustivo.
test("only a confirmed publication or an explicit advance can trigger continuity", () => {
 const triggers = { "publication-confirmed": true, advance: true } satisfies Record<ContinuityInput["trigger"], true>;
 assert.deepEqual(Object.keys(triggers).sort(), ["advance", "publication-confirmed"]);
});

test("review continuation selects modes without granting effect authorization", () => {
 const i = input(); action(i, "review");
 const s = enabled(i); s.pins[0]!.accepted.block.continuity!.review = "ask"; action(i, "review", "ask");
 s.pins[0]!.accepted.block.continuity!.review = "manual"; pause(i, "manual");
 delete s.pins[0]!.accepted.block.continuity; pause(i, "manual");
 assert.equal(s.pins[0]!.accepted.block.review.mode, "ask");
 assert.equal(s.pins[0]!.accepted.block.corrections.mode, "ask");
});

test("land requires current observed review facts; stale or receipt-only observations stop", () => {
 const i = reviewed(); action(i, "land");
 pause({ ...i, reviewObserved: null }, "review-facts-required");
 pause({ ...i, reviewObserved: { operationId: "review1", subjectId: "old-head" } }, "review-facts-required");
 pause({ ...i, reviewObserved: { operationId: "missing", subjectId: "head1" } }, "review-facts-required");
 const s = enabled(i); s.currentSubject = "new-head"; pause(i, "subject-required");
});

test("unresolved findings select fix, human-required findings pause, no mutation", () => {
 const i = reviewed(); finding(i);
 const before = JSON.stringify(i); action(i, "fix"); assert.equal(JSON.stringify(i), before);
 const f = enabled(i).ledger[0]!;
 f.dispositions.push({ findingId: f.id, subjectId: "head1", observationHash: f.observations[0]!.hash, observationSequence: 1, reason: "needs person", at, status: "human-required", evidenceIds: [] });
 pause(i, "human-required");
});

test("pending/unknown operations are never replayed, failed effects stop", () => {
 for (const status of ["pending", "unknown", "failed"] as const) {
  const i = reviewed(), s = enabled(i), op = s.operations[0]!;
  if (status === "failed" && op.status === "confirmed") op.receipt.outcome = "failed";
  else if (status === "pending") s.operations = [{ ...op, status: "pending" }];
  else if (status === "unknown") s.operations = [{ ...op, status: "unknown", reason: "lost response" }];
  pause(i, status === "failed" ? "operation-failed" : "operation-unsettled");
 }
});

test("existing attempts/time limits stop; rounds limit applies to new fixes only", () => {
 for (const budget of [{ attemptsUsed: 12 }, { activeMilliseconds: 7200000 }]) {
  const i = input(); Object.assign(enabled(i).budget, budget); pause(i, "budget-exhausted");
 }
 const i = reviewed(); enabled(i).budget.roundsUsed = 2; action(i, "land");
 // Ingest against the valid baseline, then project exhausted accounting into the pure selector.
 enabled(i).budget.roundsUsed = 0; finding(i);
 enabled(i).budget.roundsUsed = 2; pause(i, "rounds-exhausted");
});

test("active correction yields model implement/verify; correction PR follows fix, not entry", () => {
 const i = reviewed(), s = enabled(i), r = round();
 s.corrections = [{ ...r, status: "coding" }]; s.stage = "corrections";
 for (const phase of ["implement", "verify"] as const) {
  i.workflow.phase = phase; assert.deepEqual(select(i), { kind: "yield", reason: "correction-model" });
 }
 // Publicar la corrección es push, no otra ronda: el selector lo distingue para el diálogo de continuidad.
 i.workflow.phase = "pr"; action(i, "push", "auto", "fix");
 s.budget.roundsUsed = 2; action(i, "push", "auto", "fix");
 s.corrections = [{ ...r, status: "verified", newSubjectId: "head2", head: "e".repeat(40), fingerprint: "f".repeat(64) }]; action(i, "push", "auto", "fix");
 enabled(i).pins[0]!.accepted.block.continuity!.fix = "ask"; action(i, "push", "ask", "fix");
 enabled(i).pins[0]!.accepted.block.continuity!.fix = "manual"; pause(i, "manual");
 s.corrections = [{ ...r, status: "failed", failedHead: r.startHead, failedFingerprint: r.startFingerprint, reason: "verification failed" }]; pause(i, "correction-failed");
});

test("workflow pauses/blocks and terminal or unconfigured Ship never invent effects", () => {
 const i = input(); i.workflow.status = "paused"; pause(i, "workflow-paused");
 i.workflow.status = "waiting"; pause(i, "workflow-waiting");
 i.workflow.status = "active"; i.workflow.blockedReason = "Need facts"; pause(i, "workflow-blocked");
 i.workflow.blockedReason = ""; const s = enabled(i); s.stage = "paused"; pause(i, "lifecycle-paused");
 s.stage = "ship"; pause(i, "ship-unconfigured");
 s.pins[0]!.accepted.block.ship = { status: "not-applicable", targets: [] }; action(i, "ship");
 for (const stage of ["complete", "delivered"] as const) { s.stage = stage; assert.deepEqual(select(i), { kind: "complete" }); }
});

test("each continuation stage independently honors ask/manual without changing effect policy", () => {
 for (const stage of ["fix", "land", "ship"] as const) {
  const i = reviewed(), s = enabled(i);
  if (stage === "fix") finding(i);
  const current = enabled(i);
  if (stage === "ship") { current.stage = "ship"; current.pins[0]!.accepted.block.ship = { status: "not-applicable", targets: [] }; }
  const block = current.pins[0]!.accepted.block;
  block.continuity![stage] = "ask"; action(i, stage, "ask");
  block.continuity![stage] = "manual"; pause(i, "manual");
  assert.equal(block.corrections.mode, "ask"); assert.equal(block.land.mode, "ask");
  assert.equal(s.budget.attemptsUsed, 1);
 }
});

test("new HEAD requires its own Review, pushed correction never replays fix", () => {
 const i = reviewed(), s = enabled(i), previous = s.subjects[0]!;
 s.subjects.push({ ...previous, id: "head2", headSha: "e".repeat(40) }); s.currentSubject = "head2";
 s.corrections = [{ ...round(), status: "pushed", newSubjectId: "head2", head: "e".repeat(40), fingerprint: "f".repeat(64), pushOperationId: "push1" }];
 action(i, "review");
});

test("last admitted correction can finish model work, but exhausted attempts cannot reserve push", () => {
 const i = reviewed(), s = enabled(i), op = s.operations[0]!, r = round();
 s.stage = "corrections";
 s.corrections = [{ ...r, status: "coding" }];
 s.operations.push({ ...op, id: r.operationId, kind: "correction", status: "pending" });
 s.budget.attemptsUsed = s.pins[0]!.accepted.block.budget.maxAttempts;
 for (const phase of ["implement", "verify"] as const) {
  i.workflow.phase = phase;
  assert.deepEqual(select(i), { kind: "yield", reason: "correction-model" });
 }
 i.workflow.phase = "pr"; pause(i, "budget-exhausted");
 i.workflow.phase = "implement";
 s.budget.activeMilliseconds = s.pins[0]!.accepted.block.budget.activeSeconds * 1000;
 pause(i, "budget-exhausted");
});

test("reobserved corrected findings can reach human confirmation without another round", () => {
 const i = reviewed(); finding(i); const s = enabled(i), f = s.ledger[0]!;
 s.evidence.push({ id: "verified1", subjectId: "head1", operationId: "review1", kind: "verification", outcome: "pass", at });
 f.dispositions.push({ findingId: f.id, subjectId: "old-head", observationHash: f.observations[0]!.hash, observationSequence: 1, reason: "fixed before review", at, status: "corrected", evidenceIds: ["verified1"] });
 s.budget.roundsUsed = s.pins[0]!.accepted.block.corrections.maxRounds;
 action(i, "fix");
 s.evidence = []; pause(i, "rounds-exhausted");
});

test("rounds exhausted with corrections auto: the chain does not confirm already corrected findings, so it pauses for rounds", () => {
 const i = reviewed(); finding(i); const s = enabled(i), f = s.ledger[0]!, block = s.pins[0]!.accepted.block;
 s.evidence.push({ id: "verified1", subjectId: "head1", operationId: "review1", kind: "verification", outcome: "pass", at });
 f.dispositions.push({ findingId: f.id, subjectId: "old-head", observationHash: f.observations[0]!.hash, observationSequence: 1, reason: "fixed before review", at, status: "corrected", evidenceIds: ["verified1"] });
 s.budget.roundsUsed = block.corrections.maxRounds;
 block.corrections.mode = "auto";
 // En la cadena, corrections auto no abre «Ya corregidos»: sin rondas no hay acción, ni con fix auto ni con ask.
 for (const fix of ["auto", "ask"] as const) {
  block.continuity = { ...allAuto, fix };
  assert.deepEqual(select(i), { kind: "pause", reason: "rounds-exhausted" }, `fix ${fix}`);
 }
 // Con fix manual lo corre la persona con /omi-work fix, que sí confirma los ya corregidos.
 block.continuity = { ...allAuto, fix: "manual" };
 assert.deepEqual(select(i), { kind: "pause", reason: "manual", stage: "fix" });
});

test("the reserved coding correction yields without replay; PR continues fix, unknown never does", () => {
 const i = reviewed(), s = enabled(i), r = round(), op = s.operations[0]!;
 s.corrections = [{ ...r, status: "coding" }]; s.stage = "corrections";
 s.operations.push({ ...op, id: r.operationId, kind: "correction", status: "pending" });
 i.workflow.phase = "implement";
 assert.deepEqual(select(i), { kind: "yield", reason: "correction-model" });
 i.workflow.phase = "verify";
 assert.deepEqual(select(i), { kind: "yield", reason: "correction-model" });
 i.workflow.phase = "pr"; action(i, "push", "auto", "fix");
 s.operations[1] = { ...op, id: r.operationId, kind: "correction", status: "unknown", reason: "uncertain" };
 pause(i, "operation-unsettled");
});

// S2.3 · Un stack publicado no entra a la cadena.
const stackPull = (index: number, base: string) => ({ title: `Parte ${index}`, steps: [`C${index}`], branch: `feat/work-${index}`, base, head: String(index).repeat(40),
 number: 80 + index, url: `https://github.com/${repo}/pull/${80 + index}`, status: "draft" as const });
test("a published stack pauses entry as stack-unsupported without offering adopt, whatever entry asks", () => {
 const i = input(), published = workflow(); i.workflow = published;
 const single = published.publication;
 i.workflow.publication = { ...single, stack: [stackPull(1, "main"), stackPull(2, "feat/work-1")] };
 for (const entry of ["auto", "ask"] as const) {
  const selected = select({ ...i, config: { ...config(), continuity: { ...allAuto, entry } }, trigger: "publication-confirmed" });
  assert.deepEqual(selected, { kind: "pause", reason: "stack-unsupported", stage: "entry" }, `entry ${entry}`);
 }
 // Sin stack, la misma publicación sigue ofreciendo la adopción.
 i.workflow.publication = single;
 action({ ...i, trigger: "publication-confirmed" }, "adopt", "auto", "entry");
});

// S2.3 · «Ya corregidos» y Review no observada en la cadena.
test("rounds exhausted: confirming already corrected findings is offered only while some are still pending", () => {
 const i = reviewed(); finding(i);
 // Queda otro hallazgo nuevo, sin corregir.
 i.workflow.lifecycle = ingestLifecycleFinding(enabled(i), { id: "finding2", provider: "local", externalId: "f2", operationId: "review1", subjectId: "head1", text: "Otro error", severity: "medium", resolved: false, outdated: false, at });
 const s = enabled(i), corrected = s.ledger[0]!;
 s.evidence.push({ id: "verified1", subjectId: "head1", operationId: "review1", kind: "verification", outcome: "pass", at });
 corrected.dispositions.push({ findingId: corrected.id, subjectId: "old-head", observationHash: corrected.observations[0]!.hash, observationSequence: 1, reason: "fixed before review", at, status: "corrected", evidenceIds: ["verified1"] });
 s.budget.roundsUsed = s.pins[0]!.accepted.block.corrections.maxRounds;
 action(i, "fix"); // Todavía hay uno ya corregido para confirmar, sin otra ronda.
 // Ya confirmado en el HEAD actual: deja de estar pendiente y no hay ronda para el que queda.
 corrected.dispositions.push({ findingId: corrected.id, subjectId: "head1", observationHash: corrected.observations[0]!.hash, observationSequence: 1, reason: "confirmado por la persona", at, status: "corrected", evidenceIds: ["verified1"] });
 pause(i, "rounds-exhausted");
});

test("a Review not observed in this session names the next step from the findings already recorded", () => {
 const i = reviewed();
 assert.deepEqual(select({ ...i, reviewObserved: null }), { kind: "pause", reason: "review-facts-required", stage: "land" }, "sin hallazgos: Land relee GitHub");
 finding(i);
 assert.deepEqual(select({ ...i, reviewObserved: null }), { kind: "pause", reason: "review-facts-required", stage: "fix" }, "con hallazgos: fix");
 const f = enabled(i).ledger[0]!;
 f.dispositions.push({ findingId: f.id, subjectId: "head1", observationHash: f.observations[0]!.hash, observationSequence: 1, reason: "needs person", at, status: "human-required", evidenceIds: [] });
 pause({ ...i, reviewObserved: null }, "human-required");
 // ready/land también: sin la Review observada no se ofrece Land, pero el próximo paso es Land.
 const ready = reviewed(); enabled(ready).stage = "ready";
 assert.deepEqual(select({ ...ready, reviewObserved: null }), { kind: "pause", reason: "review-facts-required", stage: "land" });
});

test("Ship sin configurar y Ship manual pausan con motivos distintos: uno se configura, el otro se declara", () => {
 const i = input(), s = enabled(i);
 s.stage = "ship"; pause(i, "ship-unconfigured");
 s.pins[0]!.accepted.block.ship = { status: "manual", targets: [] }; pause(i, "ship-manual");
});

// R5: la pausa por una operación sin cerrar lleva la etapa del efecto, así el texto nombra el comando que la reconcilia.
test("operation-unsettled lleva la etapa de la operación sin cerrar: push y corrección = fix, review = review, land y ready = land", () => {
 const expected = { review: "review", push: "fix", correction: "fix", land: "land", ready: "land", ship: "ship" } as const;
 for (const [kind, stage] of Object.entries(expected)) for (const status of ["pending", "unknown"] as const) {
  const i = reviewed(), s = enabled(i), op = s.operations[0]!; s.operations = [{ ...op, kind: kind as typeof op.kind, status, ...(status === "unknown" ? { reason: "perdida" } : {}) } as typeof op];
  if (kind === "correction") continue; // una corrección pending propia sigue su turno (cubierto arriba); sólo unknown pausa.
  assert.deepEqual(select(i), { kind: "pause", reason: "operation-unsettled", stage }, `${kind} ${status}`);
 }
 const i = reviewed(), s = enabled(i), op = s.operations[0]!; s.operations = [{ ...op, kind: "correction", status: "unknown", reason: "x" } as typeof op];
 assert.deepEqual(select(i), { kind: "pause", reason: "operation-unsettled", stage: "fix" });
});

// Hueco c: /omi-work resume y el diálogo ¿Reanudar? dicen qué comando cierra lo que quedó sin cerrar.
test("unsettledHint nombra el comando que reconcilia cada operación sin cerrar, y nada si no hay", () => {
 const i = reviewed(), s = enabled(i), op = s.operations[0]!;
 assert.equal(unsettledHint(s), null); assert.equal(unsettledHint(undefined), null);
 for (const [kind, command] of [["push", "/omi-work fix"], ["review", "/omi-work review"], ["land", "/omi-work land"], ["ready", "/omi-work land"], ["ship", "/omi-work ship"]] as const) {
  s.operations = [{ ...op, kind, status: "pending" } as typeof op];
  const hint = unsettledHint(s); assert.ok(hint?.includes(command), `${kind}: ${hint}`); assert.match(hint ?? "", /sin repetir/);
 }
 s.corrections = [{ ...round(), status: "coding" }]; s.operations = [{ ...op, id: round().operationId, kind: "correction", status: "pending" } as typeof op]; assert.equal(unsettledHint(s), null, "una corrección en curso no es una operación para reconciliar");
 s.corrections = [];
 s.operations = [op]; s.segments = [{ id: "operation:review1", owner: "muerta", mode: "active", elapsedMilliseconds: 5, chargedMilliseconds: 5 }];
 assert.match(unsettledHint(s) ?? "", /actividad/i);
});

// #115: los frenos fijos post-PR leen las reglas de Foundations; sin reglas, lo de siempre (frenar).
const rules = (change: Partial<import("../src/harness/process-rules.ts").ProcessRules> = {}) => ({ dudas: "preguntar", rendirse: "frenar", incierta: "frenar", intentos: null, ...change } as const);
function humanRequired(i: ContinuityInput) {
 finding(i); const s = enabled(i), f = s.ledger[0]!;
 f.dispositions.push({ findingId: f.id, subjectId: "head1", observationHash: f.observations.at(-1)!.hash, observationSequence: 1, status: "human-required", evidenceIds: [], reason: "Decide una persona", at });
}
test("human-required lee Dudas: preguntarte pausa; decidir solo corrige y lo marca como duda", () => {
 const i = reviewed(); humanRequired(i);
 pause(i, "human-required"); pause({ ...i, rules: rules() }, "human-required");
 assert.deepEqual(select({ ...i, rules: rules({ dudas: "decidir" }) }), { kind: "action", action: "fix", stage: "fix", mode: "auto", doubt: "human-required" });
 // Después del PR la receta ya está aprobada: «preguntar hasta aprobar la receta» decide como decidir solo.
 assert.deepEqual(select({ ...i, rules: rules({ dudas: "decidir_tras_receta" }) }), { kind: "action", action: "fix", stage: "fix", mode: "auto", doubt: "human-required" });
});
test("rounds-exhausted y budget-exhausted leen Al rendirse: frenar pausa; seguir pasa a Land; salvo security frena ante un crítico", () => {
 const i = reviewed(); finding(i); const s = enabled(i);
 s.budget.roundsUsed = s.pins[0]!.accepted.block.corrections.maxRounds;
 pause(i, "rounds-exhausted"); pause({ ...i, rules: rules() }, "rounds-exhausted");
 assert.deepEqual(select({ ...i, rules: rules({ rendirse: "seguir" }) }), { kind: "give-up", reason: "rounds-exhausted", stage: "land" });
 assert.deepEqual(select({ ...i, rules: rules({ rendirse: "seguir_salvo_security" }) }).kind, "give-up");
 s.ledger[0]!.observations.at(-1)!.severity = "critical";
 pause({ ...i, rules: rules({ rendirse: "seguir_salvo_security" }) }, "rounds-exhausted");
 const b = reviewed(); finding(b); const sb = enabled(b);
 sb.budget.attemptsUsed = sb.pins[0]!.accepted.block.budget.maxAttempts;
 pause(b, "budget-exhausted");
 assert.deepEqual(select({ ...b, rules: rules({ rendirse: "seguir" }) }), { kind: "give-up", reason: "budget-exhausted", stage: "land" });
});
test("operation-failed lee Intentos: sin Intentos pausa como siempre; con Intentos repite hasta agotarlos", () => {
 const i = reviewed(), s = enabled(i), review = s.operations[0]!;
 if (review.status !== "confirmed") throw new Error("fixture");
 review.receipt.outcome = "failed";
 pause(i, "operation-failed"); pause({ ...i, rules: rules({ intentos: 0 }) }, "operation-failed");
 action({ ...i, rules: rules({ intentos: 1 }) }, "review");
 s.operations.push({ ...review, id: "review2", correlationId: "correlation2", retryOf: "review1" });
 pause({ ...i, rules: rules({ intentos: 1 }) }, "operation-failed");
 action({ ...i, rules: rules({ intentos: 2 }) }, "review");
});
test("la Review que no corre, sin intentos: frenar pausa; seguir la salta y Land sigue sin Review (#115)", () => {
 const i = reviewed(), s = enabled(i), review = s.operations[0]!;
 if (review.status !== "confirmed") throw new Error("fixture");
 review.receipt.outcome = "failed";
 pause({ ...i, rules: rules({ intentos: 0 }) }, "operation-failed");
 assert.deepEqual(select({ ...i, rules: rules({ intentos: 0, rendirse: "seguir" }) }), { kind: "give-up", reason: "review-failed", stage: "land" });
 s.reviewSkips = [{ subjectId: "head1", operationId: "review1", reason: "no corrió", at }];
 action({ ...i, rules: rules({ intentos: 0, rendirse: "seguir" }) }, "land");
});
test("acción incierta: frenar pausa; repetir da por fallida la ilegible (acotada por Intentos) y relee la pendiente sin repetirla (#115)", async () => {
 const { markLifecycleUnknown } = await import("../src/harness/lifecycle-state.ts");
 const i = input(), s = enabled(i);
 const intent = { id: "review1", key: "review1", kind: "review", subjectId: "head1", targetId: null, correlationId: "correlation1", retryOf: null };
 const pending = reserveLifecycleOperation(s, intent, { id: "decision1", kind: "review", subjectId: "head1", targetId: null, configHash: s.pinHash, source: "person", at }, "owner", at);
 const withPending = { ...i, workflow: { ...i.workflow, lifecycle: pending } };
 pause(withPending, "operation-unsettled");
 action({ ...withPending, rules: rules({ incierta: "repetir", intentos: 2 }) }, "review");
 const unreadable = { ...i, workflow: { ...i.workflow, lifecycle: markLifecycleUnknown(pending, "review1", "GitHub no responde", at) } };
 pause(unreadable, "operation-unsettled"); pause({ ...unreadable, rules: rules({ incierta: "frenar", intentos: 2 }) }, "operation-unsettled");
 assert.deepEqual(select({ ...unreadable, rules: rules({ incierta: "repetir", intentos: 2 }) }), { kind: "assume-failed", operationId: "review1", stage: "review" });
 pause({ ...unreadable, rules: rules({ incierta: "repetir", intentos: 0 }) }, "operation-unsettled");
});
// Review #118: «Todo automático» guarda repetir sin Intentos. Sin Intentos, repetir usa las rondas post-PR del pin (2 por defecto).
test("Acción incierta = repetir sin Intentos: repite tantas veces como rondas post-PR tiene el pin; sin reglas nuevas, ninguna", async () => {
 const { markLifecycleUnknown } = await import("../src/harness/lifecycle-state.ts");
 const auto = rules({ dudas: "decidir", rendirse: "seguir", incierta: "repetir" });
 const i = input(), s = enabled(i);
 const intent = { id: "review1", key: "review1", kind: "review", subjectId: "head1", targetId: null, correlationId: "correlation1", retryOf: null };
 const pending = reserveLifecycleOperation(s, intent, { id: "decision1", kind: "review", subjectId: "head1", targetId: null, configHash: s.pinHash, source: "person", at }, "owner", at);
 const unreadable = { ...i, workflow: { ...i.workflow, lifecycle: markLifecycleUnknown(pending, "review1", "GitHub no responde", at) } };
 assert.deepEqual(select({ ...unreadable, rules: auto }), { kind: "assume-failed", operationId: "review1", stage: "review" }, "antes frenaba: 0 reintentos");
 pause({ ...unreadable, rules: rules() }, "operation-unsettled");
 const failed = reviewed(), review = enabled(failed).operations[0]!;
 if (review.status !== "confirmed") throw new Error("fixture");
 review.receipt.outcome = "failed";
 action({ ...failed, rules: auto }, "review");
 pause({ ...failed, rules: rules() }, "operation-failed");
 enabled(failed).operations.push({ ...review, id: "review2", correlationId: "correlation2", retryOf: "review1" }, { ...review, id: "review3", correlationId: "correlation3", retryOf: "review2" });
 assert.deepEqual(select({ ...failed, rules: auto }), { kind: "give-up", reason: "review-failed", stage: "land" }, "agotó las 2 rondas: Al rendirse = seguir salta la Review");
});
// Review #118: el host sólo trata como fallo de Intentos el de una operación que cerró el intento (reservada o reconciliada en él).
test("failedInAttempt: sólo la operación que el intento cerró como fallida; un error sin operación nueva (presupuesto, un no) no lo es", () => {
 const { failedInAttempt, settledOperations } = module!;
 const i = reviewed(), s = enabled(i), review = s.operations[0]!, retry = rules({ intentos: 2 });
 if (review.status !== "confirmed") throw new Error("fixture");
 review.receipt.outcome = "failed";
 assert.equal(failedInAttempt(settledOperations(undefined), s, retry), true, "la Review que falló en este intento");
 assert.equal(failedInAttempt(settledOperations(s), s, retry), false, "ya había fallado antes: el error es de otra cosa, por ejemplo el presupuesto");
 assert.equal(failedInAttempt(settledOperations(undefined), s, rules()), false, "sin reintentos no hay nada que repetir");
 const pending = { ...s, operations: [{ ...review, status: "pending" as const }] };
 assert.equal(failedInAttempt(settledOperations(pending as typeof s), s, retry), true, "una pendiente que el intento reconcilió como fallida también");
});

// D: un hallazgo low no abre ronda. Queda diferido al ingerir la Review, anotado en el PR, y la cadena sigue a Land.
// En las corridas reales los 35 hallazgos post-PR fueron low: gastaban las 2 rondas y nunca se llegaba al merge.
const reviewFinding = (externalId: string, severity: ReviewFinding["severity"]): ReviewFinding => ({ externalId, text: `Hallazgo ${externalId}`, severity, resolved: false, outdated: false });
function recorded(findings: ReviewFinding[]): ContinuityInput {
 const i = reviewed();
 i.workflow.lifecycle = recordLifecycleReview(enabled(i), { operationId: "review1", provider: "gha", at, findings, checks: [], approval: { reviewer: ".github/workflows/claude-review.yml", state: "changes-requested", externalId: "run:1:1" } });
 return i;
}
test("D: una Review con sólo hallazgos low los deja diferidos al ingerir; no abre ronda y la cadena sigue a Land", () => {
 const i = recorded([reviewFinding("L1", "low"), reviewFinding("L2", "low")]), s = enabled(i);
 assert.deepEqual(s.ledger.map(f => f.dispositions.map(d => [d.status, d.subjectId, d.evidenceIds.length])), [[["deferred", "head1", 0]], [["deferred", "head1", 0]]], "una disposición cada uno, del HEAD actual y sin evidencia");
 assert.match(s.ledger[0]!.dispositions[0]!.reason, /^Severidad baja: queda anotado en el PR y no abre ronda/);
 assert.deepEqual(lifecycleFindingBlocks(s), [], "nada pendiente");
 action(i, "land");
 assert.equal(s.budget.roundsUsed, 0);
 // Registrar la misma Review otra vez no agrega disposiciones ni cambia el camino.
 i.workflow.lifecycle = recordLifecycleReview(s, { operationId: "review1", provider: "gha", at, findings: [reviewFinding("L1", "low"), reviewFinding("L2", "low")], checks: [], approval: null });
 assert.deepEqual(enabled(i).ledger.map(f => f.dispositions.length), [1, 1]); action(i, "land");
});
// D (M2): diferir al ingerir no pisa lo ya decidido sobre esa observación en ese HEAD. Ej.: una persona marcó el low
// human-required, o quedó corrected con verificación; registrar otra vez la misma Review no lo vuelve deferred.
test("D: registrar otra vez la Review no pisa un low ya decidido en ese HEAD (human-required, corrected)", () => {
 for (const status of ["human-required", "corrected"] as const) {
  const i = recorded([reviewFinding("L1", "low")]); let s = enabled(i);
  const f = s.ledger[0]!, hash = f.observations.at(-1)!.hash;
  if (status === "corrected") s = registerLifecycleEvidence(s, { id: "verified1", subjectId: "head1", operationId: "review1", kind: "verification", outcome: "pass", at });
  s = disposeLifecycleFinding(s, { findingId: f.id, subjectId: "head1", observationHash: hash, status, evidenceIds: status === "corrected" ? ["verified1"] : [], reason: `Decidido: ${status}`, at });
  s = recordLifecycleReview(s, { operationId: "review1", provider: "gha", at, findings: [reviewFinding("L1", "low")], checks: [], approval: null });
  assert.deepEqual(s.ledger[0]!.dispositions.map(d => d.status), ["deferred", status], `${status}: sigue siendo la última, sin otro deferred encima`);
 }
});
test("D: low + medium abre ronda sólo por el medium; unknown, medium, high y critical abren ronda como hoy", () => {
 const i = recorded([reviewFinding("L1", "low"), reviewFinding("M1", "medium")]), s = enabled(i);
 assert.deepEqual(s.ledger.map(f => [f.id, f.dispositions.at(-1)?.status ?? null]), [["review1:L1", "deferred"], ["review1:M1", null]]);
 assert.deepEqual(lifecycleFindingBlocks(s).map(block => block.split(": ")[0]), ["review1:M1"], "sólo el medium queda pendiente");
 action(i, "fix");
 for (const severity of ["unknown", "medium", "high", "critical"] as const) {
  const other = recorded([reviewFinding("X1", severity)]);
  assert.equal(enabled(other).ledger[0]!.dispositions.length, 0, `${severity}: sin disposición al ingerir`);
  action(other, "fix");
 }
});

// Revisión de #130: lo refutado que espera a una persona también pausa tras una ronda CON commit. La Review del HEAD nuevo
// vuelve a observar el hallazgo (un comentario de GitHub sigue ahí) y la disposición human-required queda obsoleta. Antes
// OMI abría sola otra ronda sobre lo mismo (accepted>human-required>accepted>…) hasta agotarlas.
type Declared = "corrected" | "refuted";
/** finding1 (comentario de GitHub) pasó por rondas cerradas con commit, una por elemento de `rounds`: head1 → head2 → …
 * Cada una lo declaró como dice y lo dejó dispuesto así en su HEAD nuevo. Después, la Review del último HEAD lo vuelve a
 * observar. `source`: quién abrió cada ronda (scopeSource); por defecto, OMI sola. */
function reobserved(rounds: { declared: Declared; status: "corrected" | "human-required" | "deferred"; source?: "person" | "policy" | "decided" }[]): ContinuityInput {
 const i = reviewed(); finding(i);
 const s = enabled(i), f = s.ledger[0]!, review = s.operations[0]!, subject = s.subjects[0]!;
 assert.ok(review.status === "confirmed");
 f.observations[0]!.provider = "github"; f.observations[0]!.severity = "unknown";
 rounds.forEach((r, n) => {
  const from = `head${n + 1}`, to = `head${n + 2}`, o = f.observations.at(-1)!;
  f.dispositions.push({ findingId: f.id, subjectId: from, observationHash: o.hash, observationSequence: f.observations.length, status: "accepted", evidenceIds: [], reason: "Para la ronda", at });
  s.corrections = [...s.corrections ?? [], { ...round(), operationId: `correction${n + 1}`, subjectId: from, scopeSource: r.source ?? "decided", findings: [{ id: f.id, hash: o.hash, sequence: f.observations.length, dispositionSequence: f.dispositions.length }],
   declared: [{ id: f.id, disposition: r.declared, ...(r.declared === "refuted" ? { reason: "No es parte del issue" } : {}) }], status: "pushed", newSubjectId: to, head: `${n + 2}`.repeat(40), fingerprint: "f".repeat(64), pushOperationId: `push${n + 1}` }];
  f.dispositions.push({ findingId: f.id, subjectId: to, observationHash: o.hash, observationSequence: f.observations.length, status: r.status, evidenceIds: r.status === "corrected" ? [`verification:correction${n + 1}`] : [], reason: `Ronda ${n + 1}`, at });
  // El HEAD nuevo, su Review y la observación de nuevo del mismo comentario: la disposición de la ronda queda obsoleta.
  s.subjects.push({ ...subject, id: to, headSha: `${n + 2}`.repeat(40) }); s.currentSubject = to;
  s.operations.push({ ...review, id: `review${n + 2}`, subjectId: to, correlationId: `correlation${n + 2}`, receipt: { ...review.receipt, operationId: `review${n + 2}`, correlationId: `correlation${n + 2}`, subjectId: to, verifiedSubjectId: to } } as typeof review);
  f.observations.push({ ...o, subjectId: to, operationId: `review${n + 2}`, hash: `${n + 2}`.repeat(64), sequence: f.observations.length + 1 });
 });
 // Queda al menos una ronda: la pausa no es por rondas agotadas.
 s.budget.roundsUsed = rounds.length; s.pins[0]!.accepted.block.corrections.maxRounds = rounds.length + 1;
 return { ...i, reviewObserved: { operationId: `review${rounds.length + 1}`, subjectId: s.currentSubject! }, rules: rules({ dudas: "decidir" }) };
}
test("refutado y human-required en una ronda con commit: la Review del HEAD nuevo lo vuelve a observar y pausa, también con Dudas = decidir", () => {
 const i = reobserved([{ declared: "refuted", status: "human-required" }]);
 assert.equal(enabled(i).ledger[0]!.dispositions.at(-1)?.subjectId, "head2", "la disposición es del HEAD de la ronda");
 assert.deepEqual(select(i), { kind: "pause", reason: "human-required" }, "no abre sola otra ronda sobre lo que su corrector refutó");
 assert.deepEqual(select({ ...i, rules: rules({ dudas: "decidir_tras_receta" }) }), { kind: "pause", reason: "human-required" });
 // Una persona lo mandó a corregir (/omi-work fix: otra ronda que lo incluye) y el corrector lo volvió a refutar: pausa otra vez.
 pause(reobserved([{ declared: "refuted", status: "human-required" }, { declared: "refuted", status: "human-required", source: "person" }]), "human-required");
});
test("el caso sano sigue abriendo ronda: nunca refutado, refutado y diferido, o refutado y después corregido en la ronda que pidió una persona", () => {
 const fix = { kind: "action", action: "fix", stage: "fix", mode: "auto" };
 assert.deepEqual(select(reobserved([{ declared: "corrected", status: "corrected" }])), fix, "corregido y vuelto a observar: como hoy");
 assert.deepEqual(select(reobserved([{ declared: "refuted", status: "deferred" }])), fix, "diferido no espera a una persona: como hoy");
 assert.deepEqual(select(reobserved([{ declared: "refuted", status: "human-required" }, { declared: "corrected", status: "corrected", source: "person" }])), fix,
  "la última ronda que lo tuvo lo corrigió: lo refutado antes ya no lo retiene");
});
