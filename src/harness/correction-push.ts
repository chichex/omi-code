// Push host acotado: SHA literal a la misma rama propia, jamás HEAD móvil/main/force ni PR nuevo.
import { setTimeout as sleep } from "node:timers/promises";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { Runner } from "../core/exec.ts";
import { parseWorkflow, type WorkflowV2 } from "./model.ts";
import { readWorkflow, updateWorkflow } from "./store.ts";
import { lifecycleAssert, sameData } from "./lifecycle-invariants.ts";
import { lifecycleRef } from "./lifecycle-config.ts";
import { CorrectionPushRequestSchema, type CorrectionPushRequest } from "./correction-schema.ts";
import { closedWithoutCommit } from "./correction-round.ts";
import { PullSchema } from "./lifecycle-github-schema.ts";
import { boundedGitHubRunner } from "./lifecycle-github-read.ts";
import { fixedGitPush, originDestination, type RemoteBranch } from "./fixed-git-push.ts";
import { confirmLifecycleOperation } from "./lifecycle-state.ts";
import { isApproved, recipeApprovalHash } from "./state.ts";
import { pushReceiptId } from "./pr-base.ts";
export interface CorrectionPushStore { checkout: WorkflowV2["checkout"]; issue: number; operationId: string; persist?: typeof updateWorkflow }
export interface CorrectionPushDeps {
 runner?: Runner; signal: AbortSignal; beforePush: (request: CorrectionPushRequest) => Promise<void>;
 repository: (signal: AbortSignal) => Promise<unknown>; currentPr: (signal: AbortSignal) => Promise<unknown>; snapshot: (signal: AbortSignal) => Promise<unknown>;
 recordRequest?: (request: CorrectionPushRequest) => Promise<void>; workflowStore?: CorrectionPushStore;
 /** Lecturas del PR tras el push: la API de GitHub puede tardar en reflejar el HEAD nuevo. Esperas entre lecturas, en ms. */
 readDelays?: readonly number[]; wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}
export const PUSH_READ_DELAYS: readonly number[] = [500, 1000, 2000, 4000];
function context(original: unknown, operationId: string) {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled" && state.pullRequest?.ownership === "adopted", "falta PR adoptado");
 const s = state.lifecycle, op = s.operations.find(o => o.id === operationId);
 // Una ronda cerrada sin commit no tiene nada que publicar: nunca es la de un push.
 const round = s.corrections?.find(r => ["verified", "pushed"].includes(r.status) && !closedWithoutCommit(r) && "newSubjectId" in r && r.newSubjectId === op?.subjectId);
 lifecycleAssert(op?.kind === "push" && round && (round.status === "verified" || round.status === "pushed"), "push sin corrección verificada");
 const before = s.subjects.find(x => x.id === round.subjectId), after = s.subjects.find(x => x.id === round.newSubjectId);
 lifecycleAssert(before && after && !after.mergedSha && before.number === after.number && after.number === state.pullRequest.number && after.branch === state.checkout.branch && after.base === state.pullRequest.base, "sujeto/PR/rama ajenos o mergeados");
 lifecycleAssert(lifecycleRef(after.branch) && !after.branch.startsWith("refs/") && !["main", "master", "HEAD", after.base].includes(after.branch), "nunca push a main/master/base/HEAD");
 const request: CorrectionPushRequest = { repo: s.root.repo, pr: after.number, branch: after.branch, base: after.base, beforeHead: before.headSha, head: round.head, fingerprint: round.fingerprint, correctionId: round.operationId, correlationId: op.correlationId };
 lifecycleAssert(Value.Check(CorrectionPushRequestSchema, request) && request.head === after.headSha && request.fingerprint === after.contentHash, "request push inválido");
 return { state, s, op, round, request };
}
function matchesPr(input: unknown, request: CorrectionPushRequest, head: string): input is Static<typeof PullSchema> {
 return Value.Check(PullSchema, input) && input.number === request.pr && input.base.repo.full_name.toLowerCase() === request.repo && input.head.repo?.full_name.toLowerCase() === request.repo && input.head.ref === request.branch && input.base.ref === request.base && input.head.sha === head;
}
async function claim(store: CorrectionPushStore, request: CorrectionPushRequest): Promise<void> {
 const current = await readWorkflow(store.checkout, store.issue); lifecycleAssert(current, "falta trabajo durable");
 await (store.persist ?? updateWorkflow)(store.checkout, store.issue, current.revision, saved => {
  const c = context(saved, store.operationId);
  lifecycleAssert(isApproved(c.state) && recipeApprovalHash(c.state) === c.round.scopeHash && c.state.status === "active" && c.s.stage === "corrections" && c.op.status === "pending" && !c.op.pushRequest && c.op.configHash === c.s.pinHash && sameData(c.request, request), "push reservado/obsoleto; sólo observar, no replay");
  c.op.pushRequest = request; return { ...c.state, revision: c.state.revision + 1 };
 });
}
const Repository = Type.Object({ full_name: Type.String(), default_branch: Type.String() });
async function assertDestination(state: WorkflowV2, request: CorrectionPushRequest, deps: CorrectionPushDeps): Promise<string> {
 const repo = await deps.repository(deps.signal);
 lifecycleAssert(Value.Check(Repository, repo) && repo.full_name.toLowerCase() === request.repo && lifecycleRef(repo.default_branch) && repo.default_branch !== request.branch, "default branch/repo desconocidos o destino protegido");
 return originDestination(state.checkout.root, request.repo, deps.runner ?? boundedGitHubRunner, deps.signal);
}
const GitSnapshot = Type.Object({ head: Type.String(), fingerprint: Type.String(), branch: Type.String(), clean: Type.Boolean(), ancestor: Type.Boolean() }, { additionalProperties: false });
export async function pushPostPrCorrection(original: unknown, operationId: string, deps: CorrectionPushDeps): Promise<{ status: "confirmed" | "unknown"; reason: string }> {
 const { state, s, op, round, request } = context(original, operationId);
 lifecycleAssert(isApproved(state) && recipeApprovalHash(state) === round.scopeHash, "la receta/alcance cambió antes del push");
 lifecycleAssert(state.status === "active" && state.phase === "pr" && s.stage === "corrections" && op.status === "pending" && !op.pushRequest && op.configHash === s.pinHash && s.currentSubject === op.subjectId, "falta push pending vigente o ya reclamado");
 const decision = s.decisions.find(d => d.id === op.decisionId);
 lifecycleAssert(decision && (decision.source === "person" || decision.authorityHash), "corrections:auto no autoriza push; falta permiso independiente");
 deps.signal.throwIfAborted(); await deps.beforePush(request); deps.signal.throwIfAborted();
 const before = await deps.currentPr(deps.signal);
 lifecycleAssert(Value.Check(PullSchema, before) && before.state === "open" && !before.merged && (matchesPr(before, request, request.beforeHead) || matchesPr(before, request, request.head)), "HEAD remoto ajeno/PR mergeado: no sobrescribir humano");
 async function record(): Promise<void> {
  if (deps.recordRequest) await deps.recordRequest(request);
  else { lifecycleAssert(deps.workflowStore?.operationId === operationId, "falta claim durable del push"); await claim(deps.workflowStore, request); }
 }
 // El PR ya tiene el HEAD pedido (otro push del mismo SHA, o un fallo por lectura vieja): se reclama para poder cerrarlo, sin empujar nada.
 if (matchesPr(before, request, request.head)) { await record(); return { status: "confirmed", reason: "El PR ya tenía el HEAD pedido; no se empujó nada" }; }
 const snapshot = await deps.snapshot(deps.signal);
 lifecycleAssert(Value.Check(GitSnapshot, snapshot) && snapshot.clean && snapshot.ancestor && snapshot.head === request.head && snapshot.fingerprint === request.fingerprint && snapshot.branch === request.branch, "Git cambió/no está limpio o no es fast-forward");
 await deps.beforePush(request); deps.signal.throwIfAborted(); const destination = await assertDestination(state, request, deps);
 const finalPr = await deps.currentPr(deps.signal); const finalSnapshot = await deps.snapshot(deps.signal);
 lifecycleAssert(Value.Check(PullSchema, finalPr) && finalPr.state === "open" && !finalPr.merged && matchesPr(finalPr, request, request.beforeHead) && Value.Check(GitSnapshot, finalSnapshot) && sameData(snapshot, finalSnapshot), "cambió PR/Git durante confirmación: renovar decisión");
 await record(); deps.signal.throwIfAborted();
 try {
  await fixedGitPush(state.checkout, destination, request, deps.runner ?? boundedGitHubRunner, deps.signal);
 } catch { /* Puede haber llegado: sólo leer la identidad, nunca repetir push. */ }
 const delays = deps.readDelays ?? PUSH_READ_DELAYS, wait = deps.wait ?? ((ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }));
 for (let attempt = 0; attempt <= delays.length; attempt++) {
  try {
   const after = await deps.currentPr(deps.signal); deps.signal.throwIfAborted();
   if (matchesPr(after, request, request.head)) return { status: "confirmed", reason: "HEAD del mismo PR confirmado por lectura" };
  } catch { /* Unknown conserva reserva/request; se reintenta la lectura. */ }
  const delay = delays[attempt];
  try { if (delay !== undefined) await wait(delay, deps.signal); } catch { break; }
  if (deps.signal.aborted) break;
 }
 return { status: "unknown", reason: "Push incierto/HEAD ajeno; conservar request y observar sin replay" };
}
export interface SettleDeps { signal: AbortSignal; delays: readonly number[]; wait: (milliseconds: number) => Promise<void>; readPr: () => Promise<unknown>; baseTip: () => Promise<string> }
/** GitHub fija la base del PR con el push, pero puede informarla después que el HEAD nuevo. Si la lectura todavía trae
 * `previousBase` (la base del PR antes del push) y la punta de la rama base ya es otra, relee con las esperas del push
 * hasta ver la base nueva del mismo HEAD y la misma rama base. Si no llega, devuelve la lectura original: el recibo queda
 * como siempre y Review/Land dicen que el PR cambió, con su salida. Sólo lee. Ej.: base A, main en B → relee hasta ver B. */
export async function settledPushedPr(observed: unknown, previousBase: string, deps: SettleDeps): Promise<unknown> {
 if (!Value.Check(PullSchema, observed) || observed.base.sha !== previousBase) return observed;
 let tip: string; try { tip = await deps.baseTip(); } catch { return observed; } // Sin la punta no hay evidencia de demora.
 if (tip === previousBase) return observed;
 for (const delay of deps.delays) {
  try { await deps.wait(delay); } catch { break; }
  if (deps.signal.aborted) break;
  let again: unknown; try { again = await deps.readPr(); } catch { continue; }
  if (Value.Check(PullSchema, again) && again.number === observed.number && again.head.sha === observed.head.sha && again.head.ref === observed.head.ref && again.base.ref === observed.base.ref
   && again.base.repo.full_name.toLowerCase() === observed.base.repo.full_name.toLowerCase() && again.base.sha !== previousBase) return again;
 }
 return observed;
}
/** Reconoce el efecto observado, incluso al reconciliar después de una respuesta perdida. No hace push. GitHub fija
 * `pull.base.sha` con cada push: si la base que informa ya no es la del sujeto (main avanzó), el recibo la guarda. */
export function acceptCorrectionPush(original: unknown, operationId: string, observedPr: unknown, at: string): WorkflowV2 {
 const { state, s, op, round, request } = context(original, operationId);
 lifecycleAssert(op.pushRequest && sameData(op.pushRequest, request) && matchesPr(observedPr, request, request.head), "recibo no prueba el HEAD del mismo PR");
 if (op.status === "confirmed") { lifecycleAssert(op.receipt.outcome === "succeeded", "resultado de push conflictivo"); return state; }
 const pushed = s.subjects.find(x => x.id === op.subjectId); lifecycleAssert(pushed, "falta el sujeto del push");
 let lifecycle = confirmLifecycleOperation(s, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: op.subjectId, externalId: pushReceiptId(request.pr, request.head, observedPr.base.sha, pushed.baseSha), outcome: "succeeded", at });
 lifecycleAssert(lifecycle.corrections && state.pullRequest, "identidad/ronda perdida");
 const index = lifecycle.corrections.findIndex(r => r.operationId === round.operationId); lifecycle.corrections[index] = { ...round, status: "pushed", pushOperationId: operationId };
 lifecycle.stage = "review"; state.lifecycle = lifecycle; state.pullRequest = { ...state.pullRequest, head: request.head }; state.phase = "review";
 state.revision++; state.activity = "Push al mismo PR confirmado; requiere nueva Review del SHA actual";
 return parseWorkflow(JSON.stringify(state));
}
export type PushReconciliation =
 | { status: "accepted"; state: WorkflowV2 }
 | { status: "failed"; state: WorkflowV2; cause: "not-arrived" | "foreign-head" | "branch-gone" | "pr-closed"; head: string }
 /** retry "api": el ref remoto ya tiene el push y sólo falta que la API del PR lo refleje; releerla es seguro. */
 | { status: "uncertain"; reason: string; retry?: "api" };
const REREAD = "Repetí /omi-work fix para releer (leer es seguro; no se repite el push)";
function closeFailed(state: WorkflowV2, operationId: string, externalId: string, activity: string, at: string): WorkflowV2 {
 const { s, op } = context(state, operationId);
 const lifecycle = confirmLifecycleOperation(s, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: null, externalId: externalId.slice(0, 256), outcome: "failed", at });
 return parseWorkflow(JSON.stringify({ ...state, lifecycle, revision: state.revision + 1, activity }));
}
/** Cierra un push pending/unknown con request reclamado. Sólo lee. La API REST de pulls es eventualmente consistente: «no llegó» exige el ref remoto
 * (git ls-remote), nunca sólo un HEAD viejo en el PR. Otro valor en el remoto es un HEAD ajeno (push humano): se cierra como fallido y no se pisa. */
export function reconcileCorrectionPush(original: unknown, operationId: string, observedPr: unknown, at: string, remote: RemoteBranch): PushReconciliation {
 const { state, op, request } = context(original, operationId);
 lifecycleAssert(op.status !== "confirmed" && op.pushRequest && sameData(op.pushRequest, request), "no hay un push reclamado sin cerrar");
 if (matchesPr(observedPr, request, request.head)) return { status: "accepted", state: acceptCorrectionPush(state, operationId, observedPr, at) };
 const seen = Value.Check(PullSchema, observedPr) ? `el PR muestra HEAD ${observedPr.head.sha}, ${observedPr.merged ? "mergeado" : observedPr.state}` : "la lectura del PR es inválida";
 const expected = `esperaba ${request.head} (push) o ${request.beforeHead} (sin push)`;
 if (remote.kind === "unreadable") return { status: "uncertain", reason: `No pude leer el ref remoto de ${request.branch} (${remote.reason}); ${seen} y un HEAD viejo no prueba que el push no llegó. ${REREAD}` };
 if (remote.kind === "absent" && Value.Check(PullSchema, observedPr) && (observedPr.merged || observedPr.state !== "open"))
  return { status: "failed", cause: "branch-gone", head: request.beforeHead, state: closeFailed(state, operationId, `ref:${request.branch}:ausente`, `La rama remota ya no existe: el PR se ${observedPr.merged ? "mergeó" : "cerró"}. El push no se repite; seguí a mano o /omi-work stop`, at) };
 if (remote.kind === "absent") return { status: "uncertain", reason: `La rama remota ${request.branch} no existe; ${seen}; ${expected}. ${REREAD}` };
 const gone = Value.Check(PullSchema, observedPr) && observedPr.number === request.pr && observedPr.head.ref === request.branch && (observedPr.merged || observedPr.state !== "open");
 if (gone && (remote.sha === request.beforeHead || remote.sha === request.head)) {
  const arrived = remote.sha === request.head, how = observedPr.merged ? "mergeó" : "cerró";
  return { status: "failed", cause: "pr-closed", head: remote.sha, state: closeFailed(state, operationId, `pull:${request.pr}:${remote.sha}`, arrived ? `El PR se ${how} y ya no está abierto: el push llegó a la rama, pero no hay Review posible. No se repite; seguí a mano o /omi-work stop` : `El PR se ${how} sin la corrección: el push no llegó. No se repite; seguí a mano o /omi-work stop`, at) };
 }
 if (remote.sha === request.head) return { status: "uncertain", retry: "api", reason: `El ref remoto de ${request.branch} ya tiene el push (${remote.sha.slice(0, 12)}) pero la API del PR todavía no lo refleja (${seen}). ${REREAD} en unos segundos` };
 const open = Value.Check(PullSchema, observedPr) && observedPr.state === "open" && !observedPr.merged;
 if (remote.sha === request.beforeHead) {
  if (!matchesPr(observedPr, request, request.beforeHead) || !open) return { status: "uncertain", reason: `${sentence(seen)}; el remoto sigue en ${request.beforeHead}; ${expected}. Sigue incierto y no se repite el push. ${REREAD}` };
  return { status: "failed", cause: "not-arrived", head: request.beforeHead, state: closeFailed(state, operationId, `pull:${request.pr}:${request.beforeHead}`, "El push no llegó al PR: el remoto sigue en el HEAD anterior; /omi-work fix lo reintenta", at) };
 }
 return { status: "failed", cause: "foreign-head", head: remote.sha, state: closeFailed(state, operationId, `ref:${request.branch}:${remote.sha}`, `El PR avanzó a ${remote.sha.slice(0, 12)} fuera de OMI; no se sobrescribe. Seguí a mano en el PR o cerrá este trabajo con /omi-work stop`, at) };
}
const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
/** Un push reservado que nunca reclamó su envío (un assert previo falló) jamás salió: se cierra como fallido sin leer nada. */
export function closeUnclaimedPush(original: unknown, operationId: string, reason: string, at: string): WorkflowV2 {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle deshabilitado");
 const op = state.lifecycle.operations.find(o => o.id === operationId);
 lifecycleAssert(op?.kind === "push" && op.status !== "confirmed", "no hay un push sin cerrar");
 lifecycleAssert(!op.pushRequest, "el push ya reclamó su envío (hay pushRequest): se reconcilia leyendo el remoto, no se cierra a ciegas");
 const lifecycle = confirmLifecycleOperation(state.lifecycle, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: null, verifiedSubjectId: null, externalId: `push:${operationId}:sin-envio`.slice(0, 256), outcome: "failed", at });
 return parseWorkflow(JSON.stringify({ ...state, lifecycle, revision: state.revision + 1, activity: `El push no salió (${reason.slice(0, 200)}); quedó cerrado como fallido y /omi-work fix lo reintenta` }));
}
