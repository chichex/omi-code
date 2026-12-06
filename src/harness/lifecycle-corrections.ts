// Transiciones host post-PR: no reutilizan retry ni descartan publicación, evidencia o presupuesto.
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseWorkflow, MAX_STEPS, MAX_HISTORY, type WorkflowV2 } from "./model.ts";
import { isApproved, recipeApprovalHash, successful } from "./state.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { acceptedRisksFor, unacceptedBlockers } from "./security-blockers.ts";
import { initializeLifecycle, bindLifecycleSubject, confirmLifecycleOperation, registerLifecycleEvidence, disposeLifecycleFinding, disposeLifecycleFindings } from "./lifecycle-state.ts";
import { SubjectSchema, AdoptionSchema, type EnabledLifecycle } from "./lifecycle-state-schema.ts";
import { CorrectionProposalSchema, DeclaredFindingSchema, type CorrectionRound, type DeclaredFinding } from "./correction-schema.ts";
import { lifecycleRef } from "./lifecycle-config.ts";
import { declarationMatches, roundSettled, SAME_HEAD_CLOSED, sameHeadClosed } from "./correction-round.ts";
import { refutedDisposition, roundNumber } from "./correction-findings.ts";
import type { GiveUpRule } from "./process-rules.ts";
function requireCurrentGroup(s: EnabledLifecycle, round: CorrectionRound): void {
 for (const ref of round.findings) {
  const f = s.ledger.find(f => f.id === ref.id), o = f?.observations.at(-1), d = f?.dispositions.at(-1);
  lifecycleAssert(o && o.hash === ref.hash && o.sequence === ref.sequence && f?.dispositions.length === ref.dispositionSequence && d?.status === "accepted" && d.subjectId === round.subjectId, "cambió disposición/observación del grupo: requiere nueva validación humana");
 }
}
function finish(state: WorkflowV2, activity: string, at: string): WorkflowV2 {
 state.revision++; state.activity = activity; state.history = [...state.history, { phase: state.phase, at, activity }].slice(-MAX_HISTORY); return parseWorkflow(JSON.stringify(state));
}
export function adoptPostPrWorkflow(original: unknown, pin: unknown, input: unknown, observedAdoption: unknown, publication?: { head: string; number: number; revision: number }): WorkflowV2 {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(Value.Check(SubjectSchema, input) && Value.Check(AdoptionSchema, observedAdoption), "adopción/sujeto inválidos");
 lifecycleAssert(state.publication.status === "opened" && state.pullRequest?.ownership === "unadopted" && state.phase === "done" && state.status === "complete" && isApproved(state), "sólo un draft finalizado propio puede adoptarse");
 if (observedAdoption.source === "publication" && state.lifecycle.status === "disabled" && publication) {
  lifecycleAssert(publication.revision === state.revision && publication.head === state.pullRequest.head && publication.number === state.pullRequest.number, "la publicación fresca cambió; no se adopta");
  const initialized = initializeLifecycle({ workflowId: state.id, issue: state.source.number, repo: input.repo }, pin);
  const entry = initialized.pins[0]?.accepted.block.continuity?.entry;
  lifecycleAssert(entry === "auto" || entry === "ask", "entrada de continuidad no habilitada explícitamente");
  state.lifecycle = initialized;
 }
 lifecycleAssert(observedAdoption.source === "person" || observedAdoption.source === "publication" && state.lifecycle.status === "enabled", "histórico exige adopción humana explícita; restaurar no adopta");
 lifecycleAssert(!input.mergedSha && input.number === state.pullRequest.number && input.headSha === state.pullRequest.head && input.branch === state.checkout.branch && input.base === state.pullRequest.base && lifecycleRef(input.branch), "ownership/HEAD/PR/base ajenos o ya mergeados");
 const lifecycle = state.lifecycle.status === "enabled" ? state.lifecycle : initializeLifecycle({ workflowId: state.id, issue: state.source.number, repo: input.repo }, pin);
 state.lifecycle = bindLifecycleSubject(lifecycle, input, observedAdoption); state.pullRequest = { ...state.pullRequest, ownership: "adopted" };
 // Adoptar deja atrás el motivo de una pausa de entrada: lo que sigue es otra etapa.
 delete state.continuityPause;
 state.phase = "review"; state.status = "active"; state.blockedReason = ""; return finish(state, "PR adoptado explícitamente para lifecycle", observedAdoption.at);
}
function current(original: unknown) {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled" && state.pullRequest?.ownership === "adopted" && state.status === "active" && isApproved(state), "falta trabajo/PR adoptado y receta aprobada");
 const lifecycle = state.lifecycle, subject = lifecycle.subjects.find(s => s.id === lifecycle.currentSubject);
 lifecycleAssert(subject && !subject.mergedSha && subject.number === state.pullRequest.number && subject.branch === state.checkout.branch && subject.base === state.pullRequest.base, "sujeto ajeno/mergeado; después del merge requiere nuevo PR");
 return { state, lifecycle, subject };
}
export function preparePostPrCorrection(original: unknown, input: unknown): WorkflowV2 {
 const { state, lifecycle, subject } = current(original); lifecycleAssert(Value.Check(CorrectionProposalSchema, input), "propuesta host inválida");
 lifecycleAssert(state.phase === "review" && lifecycle.stage === "review" && state.steps.every(s => s.status === "done") && !(lifecycle.corrections ?? []).some(r => !roundSettled(r)), "hay una corrección pendiente o no corresponde");
 lifecycleAssert(!sameHeadClosed(lifecycle.corrections?.at(-1), lifecycle.currentSubject), SAME_HEAD_CLOSED);
 // El riesgo bajo lo exige la política (el evaluador aislado). El sí de una persona acepta el riesgo de la receta, pero no
 // un alcance nuevo (2026-11-25: una receta de riesgo alto no podía corregirse ni con el sí de la persona).
 // Con Dudas = decidir solo (#115), OMI decide como lo haría la persona: firmado con la autoridad de esa regla.
 const authorized = input.scope.source === "person" || !!input.scope.authorityHash && (input.scope.source === "decided" || input.scope.risk === "low");
 lifecycleAssert(input.scope.withinScope && input.scope.scopeHash === recipeApprovalHash(state) && authorized, "nuevo alcance/riesgo o falta validación de alcance: requiere humano");
 const pin = lifecycle.pins.find(p => p.accepted.blockHash === lifecycle.pinHash); lifecycleAssert(pin && lifecycle.budget.roundsUsed < pin.accepted.block.corrections.maxRounds, "rondas post-PR agotadas");
 lifecycleAssert(state.steps.length < MAX_STEPS && !(lifecycle.corrections ?? []).some(r => r.operationId === input.operationId), "sin espacio o ID de corrección reutilizado");
 const findings = input.findingIds.map(id => {
  const finding = lifecycle.ledger.find(f => f.id === id), observation = finding?.observations.at(-1), disposition = finding?.dispositions.at(-1);
  const op = lifecycle.operations.find(o => o.id === observation?.operationId);
  lifecycleAssert(finding && observation && observation.subjectId === subject.id && disposition?.status === "accepted" && disposition.subjectId === subject.id && disposition.observationHash === observation.hash && disposition.observationSequence === observation.sequence && op?.status === "confirmed", "hallazgo ajeno/obsoleto/no validado o requiere humano");
  return { id, hash: observation.hash, sequence: observation.sequence, dispositionSequence: finding.dispositions.length };
 });
 const failed = lifecycle.corrections?.findLast(r => r.status === "failed");
 lifecycle.corrections = [...(lifecycle.corrections ?? []), { startHead: failed?.status === "failed" ? failed.failedHead : subject.headSha, startFingerprint: failed?.status === "failed" ? failed.failedFingerprint : subject.contentHash, operationId: input.operationId, subjectId: subject.id, findings, scopeHash: input.scope.scopeHash, scopeSource: input.scope.source, ...(input.scope.authorityHash ? { authorityHash: input.scope.authorityHash } : {}), evidenceOffset: state.evidence.length, reviewOffset: state.reviews.length, at: input.at, status: "planned" }];
 lifecycle.stage = "corrections"; return finish(state, "Hallazgos agrupados y validados; falta autorización independiente de corrección", input.at);
}
export function activatePostPrCorrection(original: unknown, operationId: string, at: string): WorkflowV2 {
 const { state, lifecycle, subject } = current(original), index = lifecycle.corrections?.findIndex(r => r.operationId === operationId) ?? -1;
 const round = lifecycle.corrections?.[index], op = lifecycle.operations.find(o => o.id === operationId);
 lifecycleAssert(round?.status === "planned" && round.subjectId === subject.id && round.scopeHash === recipeApprovalHash(state) && lifecycle.stage === "corrections" && op?.kind === "correction" && op.status === "pending" && op.subjectId === subject.id && op.configHash === lifecycle.pinHash, "falta reserva correction pending vigente");
 lifecycleAssert(state.steps.length < MAX_STEPS && !state.steps.some(s => s.status !== "done"), "pasos previos pendientes");
 requireCurrentGroup(lifecycle, round);
 const next = Math.max(0, ...state.steps.map(s => Number(/^C(\d+)$/.exec(s.id)?.[1] ?? 0))) + 1, stepId = `C${next}`;
 lifecycleAssert(state.recipe && lifecycle.corrections, "falta receta/ronda");
 // El conteo, nunca el texto: un hallazgo es un dato del reviewer y el título se lee como parte del plan.
 const count = round.findings.length;
 state.steps.push({ id: stepId, title: `Corrección post-PR #${subject.number} · ronda ${lifecycle.budget.roundsUsed} · ${count} hallazgo${count === 1 ? "" : "s"}`, cases: state.recipe.cases.map(c => c.id), status: "pending", red: null, green: null, commit: null });
 // Pasa de ronda lo que vale sobre el HEAD del PR: lo aceptado sobre él y lo que su revisión repite como aceptado. Lo demás
 // ya no lo marca security en lo que se mergea. Sin esto, con el PR adoptado (sin retry ni refresh) las rondas llenaban el
 // tope de MAX_ACCEPTED_RISKS sin salida.
 const kept = acceptedRisksFor(state, round.startFingerprint);
 if (kept.length) state.acceptedRisks = kept; else delete state.acceptedRisks;
 lifecycle.corrections[index] = { ...round, status: "coding", stepId }; state.phase = "implement"; return finish(state, "Corrección autorizada: exige rojo, verde, commit y verificación nueva", at);
}
const VerifiedGitSchema = Type.Object({ clean: Type.Boolean(), ancestor: Type.Boolean() }, { additionalProperties: false });
// Arrastre (#122): verificar la ronda pasa el PR a un sujeto nuevo, y todo lector de hallazgos exige una disposición de ese
// sujeto. Sin esto, lo resuelto en el HEAD anterior volvía a contar como abierto: 5 corregidos en la ronda 1 reaparecían
// como «quedan» tras el push de la ronda 2. Pasa sólo lo resuelto en el HEAD del que parte la ronda y sobre la última
// observación del hallazgo: si otra Review lo volvió a observar, se decide de nuevo. corrected se acredita con la
// verificación de esta ronda (todos los D pasaron sobre el HEAD nuevo); deferred sigue igual. refuted-with-evidence no
// pasa: su evidencia es de otro sujeto (hoy el host no lo emite).
function carryResolved(original: EnabledLifecycle, round: CorrectionRound, subjectId: string, evidenceId: string, at: string): EnabledLifecycle {
 let changed = original;
 for (const f of original.ledger) {
  const o = f.observations.at(-1), d = f.dispositions.at(-1);
  if (!o || !d || round.findings.some(ref => ref.id === f.id) || d.subjectId !== round.subjectId || d.observationHash !== o.hash || d.observationSequence !== f.observations.length) continue;
  if (d.status === "corrected") changed = disposeLifecycleFinding(changed, { findingId: f.id, subjectId, observationHash: o.hash, status: "corrected", evidenceIds: [evidenceId], reason: `Arrastre: ya estaba corregido en ${round.subjectId}; todos los D volvieron a pasar sobre el commit de esta ronda`, at });
  else if (d.status === "deferred") changed = disposeLifecycleFinding(changed, { findingId: f.id, subjectId, observationHash: o.hash, status: "deferred", evidenceIds: [], reason: d.reason, at });
 }
 return changed;
}
/** Cómo queda cada hallazgo de la ronda en `subjectId`, en un lote. Corregido sólo lo declarado corregido, con `evidence`;
 * sin declaración (una ronda guardada por una versión anterior), todos corregidos, como antes. Un refutado queda diferido
 * o human-required según Al rendirse (`giveUp`; sin regla legible, lo más estricto): ver refutedNeedsPerson. La palabra del
 * corrector nunca es evidencia: no queda corrected ni refuted-with-evidence. Queda en el HEAD de la ronda. */
function roundDispositions(s: EnabledLifecycle, round: CorrectionRound, subjectId: string, evidence: string | null, giveUp: GiveUpRule | undefined, at: string) {
 lifecycleAssert(!round.declared || declarationMatches(round, round.declared), "la declaración del corrector no cubre la ronda");
 const number = roundNumber(s, round);
 return round.findings.map(ref => {
  const declared = round.declared?.find(d => d.id === ref.id), base = { findingId: ref.id, subjectId, observationHash: ref.hash, at };
  if (declared?.disposition !== "refuted") {
   lifecycleAssert(evidence, "corregido sin el commit verificado de la ronda");
   return { ...base, status: "corrected" as const, evidenceIds: [evidence], reason: "TDD y todos los D verificados sobre el commit de corrección" };
  }
  const severity = s.ledger.find(f => f.id === ref.id)?.observations[ref.sequence - 1]?.severity ?? "unknown";
  return { ...base, ...refutedDisposition(severity, declared.reason ?? "", number, giveUp), evidenceIds: [] };
 });
}
/** Guarda lo que el corrector declaró de cada hallazgo de la ronda en coding: corrected o refuted con motivo. No dispone
 * nada: lo hace verificar la ronda (o cerrarla sin commit). Mientras siga en coding, otra declaración reemplaza la anterior. */
export function declarePostPrCorrection(original: unknown, operationId: string, declared: unknown): WorkflowV2 {
 const { state, lifecycle } = current(original), index = lifecycle.corrections?.findIndex(r => r.operationId === operationId) ?? -1, round = lifecycle.corrections?.[index];
 lifecycleAssert(round?.status === "coding" && lifecycle.corrections, "sólo se declara sobre la ronda en curso (coding)");
 const entries = Array.isArray(declared) && declared.every(d => Value.Check(DeclaredFindingSchema, d)) ? declared as DeclaredFinding[] : [];
 lifecycleAssert(entries.length && declarationMatches(round, entries), "declaración del corrector que no cubre la ronda o refuted sin motivo");
 lifecycle.corrections[index] = { ...round, declared: structuredClone(entries) };
 return parseWorkflow(JSON.stringify(state));
}
const ObservedCheckoutSchema = Type.Object({ head: Type.String(), fingerprint: Type.String(), clean: Type.Boolean() }, { additionalProperties: false });
/** El corrector refutó todos los hallazgos y no hay nada que commitear: cierra la ronda sin HEAD nuevo ni push. Cada
 * refutado queda dispuesto en el HEAD actual; la operación de corrección cierra como exitosa sobre el mismo sujeto y la
 * ronda queda verificada sobre él (closedWithoutCommit). Cuenta en corrections.maxRounds: se reservó al abrirla.
 * `giveUp`: Al rendirse de Foundations; sin regla legible, todo lo refutado espera a una persona. */
export function closeRefutedPostPrCorrection(original: unknown, operationId: string, observed: unknown, at: string, giveUp?: GiveUpRule): WorkflowV2 {
 const { state, lifecycle, subject } = current(original), index = lifecycle.corrections?.findIndex(r => r.operationId === operationId) ?? -1, round = lifecycle.corrections?.[index];
 lifecycleAssert(round?.status === "coding" && round.scopeHash === recipeApprovalHash(state) && ["implement", "verify"].includes(state.phase) && lifecycle.stage === "corrections", "no hay una ronda en curso para cerrar");
 requireCurrentGroup(lifecycle, round);
 const declared = round.declared ?? [];
 lifecycleAssert(declared.length && declared.every(d => d.disposition === "refuted") && declarationMatches(round, declared), "cerrar sin commit exige refutar cada hallazgo de la ronda, con su motivo");
 lifecycleAssert(Value.Check(ObservedCheckoutSchema, observed) && observed.clean, "sin commit, el checkout tiene que estar limpio: deshacé los cambios o commitealos con rojo y verde");
 const step = state.steps.find(s => s.id === round.stepId);
 lifecycleAssert(step && step.status !== "done" && observed.head === round.startHead && round.startHead === subject.headSha && observed.fingerprint === round.startFingerprint && round.startFingerprint === subject.contentHash, "sin commit, el HEAD tiene que seguir en el del PR y el C de la ronda sin commit");
 const op = lifecycle.operations.find(o => o.id === operationId);
 lifecycleAssert(op?.kind === "correction" && op.status === "pending" && op.subjectId === subject.id && lifecycle.corrections, "ronda/operación ya finalizada");
 let changed = confirmLifecycleOperation(lifecycle, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: subject.id, externalId: `refuted:${subject.headSha}`, outcome: "succeeded", at });
 changed = disposeLifecycleFindings(changed, roundDispositions(changed, round, subject.id, null, giveUp, at));
 lifecycleAssert(changed.corrections, "ronda perdida");
 changed.corrections[index] = { ...round, status: "verified", newSubjectId: subject.id, head: subject.headSha, fingerprint: subject.contentHash };
 changed.stage = "review"; state.lifecycle = changed; state.phase = "review";
 // El C de la ronda queda hecho sobre el mismo HEAD: no hubo commit y el título lo dice.
 step.status = "done"; step.commit = subject.headSha; step.title = `${step.title} · sin commit: refutó todo`;
 return finish(state, `Ronda cerrada sin commit: el corrector refutó los ${round.findings.length} hallazgos; no hay push`, at);
}
/** `giveUp`: Al rendirse de Foundations, para lo que el corrector refutó; sin regla legible, espera a una persona. */
export function verifyPostPrCorrection(original: unknown, operationId: string, input: unknown, observedGit: unknown, at: string, giveUp?: GiveUpRule): WorkflowV2 {
 const { state, lifecycle, subject } = current(original); lifecycleAssert(Value.Check(SubjectSchema, input) && Value.Check(VerifiedGitSchema, observedGit), "snapshot Git de corrección inválido");
 const index = lifecycle.corrections?.findIndex(r => r.operationId === operationId) ?? -1, round = lifecycle.corrections?.[index];
 lifecycleAssert(round?.status === "coding" && round.scopeHash === recipeApprovalHash(state) && state.phase === "pr" && observedGit.clean && observedGit.ancestor, "falta verificar código actual/ancestría limpia");
 requireCurrentGroup(lifecycle, round);
 lifecycleAssert(input.number === subject.number && input.repo === subject.repo && input.branch === subject.branch && input.base === subject.base && input.baseSha === subject.baseSha && input.headSha !== round.startHead && input.contentHash !== round.startFingerprint && !input.mergedSha, "sin progreso, HEAD/base ajeno o PR mergeado");
 const step = state.steps.find(s => s.id === round.stepId), fresh = state.evidence.slice(round.evidenceOffset);
 lifecycleAssert(step?.status === "done" && step.commit === input.headSha && step.red && step.green && fresh.some(e => e.id === step.red && e.kind === "red") && fresh.some(e => e.id === step.green && e.kind === "green" && successful(e)), "falta TDD/commit propio de corrección");
 lifecycleAssert(state.recipe?.cases.every(c => { const evidence = fresh.findLast(e => e.kind === "verification" && e.caseId === c.id); return evidence && successful(evidence) && evidence.command === c.command && evidence.head === input.headSha && evidence.fingerprint === input.contentHash; }), "faltan todos los D actuales después de corregir");
 let changed = bindLifecycleSubject(lifecycle, input, { id: `correction:${operationId}`, source: "correction", at });
 const op = changed.operations.find(o => o.id === operationId); lifecycleAssert(op?.status === "pending" && changed.corrections, "ronda/operación ya finalizada");
 changed = confirmLifecycleOperation(changed, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: input.id, externalId: `commit:${input.headSha}`, outcome: "succeeded", at });
 changed = registerLifecycleEvidence(changed, { id: `verification:${operationId}`, subjectId: input.id, operationId, kind: "verification", outcome: "pass", at });
 changed = disposeLifecycleFindings(changed, roundDispositions(changed, round, input.id, `verification:${operationId}`, giveUp, at));
 changed = carryResolved(changed, round, input.id, `verification:${operationId}`, at);
 lifecycleAssert(changed.corrections, "ronda perdida"); changed.corrections[index] = { ...round, status: "verified", newSubjectId: input.id, head: input.headSha, fingerprint: input.contentHash };
 state.lifecycle = changed; return finish(state, "Corrección verificada; falta permiso de push independiente al mismo PR", at);
}
export function retryPostPrCorrection(original: unknown, operationId: string, observed: unknown, reason: string, at: string): WorkflowV2 {
 const { state, lifecycle } = current(original), index = lifecycle.corrections?.findIndex(r => r.operationId === operationId) ?? -1, round = lifecycle.corrections?.[index];
 const snapshot = Type.Object({ head: Type.String(), fingerprint: Type.String(), clean: Type.Boolean() }, { additionalProperties: false });
 lifecycleAssert(round?.status === "coding" && state.phase === "verify" && Value.Check(snapshot, observed) && observed.clean && reason.trim().length > 0, "retry post-PR sólo tras commit y fallo observado");
 const step = state.steps.find(s => s.id === round.stepId), op = lifecycle.operations.find(o => o.id === operationId);
 lifecycleAssert(step?.status === "done" && step.commit === observed.head && op?.status === "pending", "falta commit/reserva de la corrección");
 const checks = state.evidence.slice(round.evidenceOffset).filter(e => ["verification", "gate"].includes(e.kind) && e.head === observed.head && e.fingerprint === observed.fingerprint);
 const failed = checks.some(e => !successful(e)) || state.reviews.slice(round.reviewOffset).some(r => r.fingerprint === observed.fingerprint && unacceptedBlockers(state, r).length > 0);
 lifecycleAssert(failed, "no hay fallo de D/gate/seguridad observado");
 let changed = confirmLifecycleOperation(lifecycle, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: null, externalId: `verification-failed:${observed.head}`, outcome: "failed", at });
 lifecycleAssert(changed.corrections, "ronda perdida"); changed.corrections[index] = { ...round, status: "failed", failedHead: observed.head, failedFingerprint: observed.fingerprint, reason: reason.slice(0, 256) };
 changed.stage = "review"; state.lifecycle = changed; state.phase = "review";
 return finish(state, "Verificación falló: ronda consumida, historial/PR intactos; requiere otra corrección autorizada", at);
}
