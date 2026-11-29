// Cerrar un Land o un Ready incierto leyendo el PR. Sólo lee: nunca mergea, nunca marca ready, nunca reusa una decisión vieja.
import { Value } from "typebox/value";
import { parseWorkflow, type WorkflowV2 } from "./model.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { confirmLifecycleOperation, type EnabledLifecycle } from "./lifecycle-state.ts";
import { PullSchema } from "./lifecycle-github-schema.ts";
import { acceptObservedMerge } from "./lifecycle-land.ts";
import { mergedPull } from "./land-operation.ts";
type Operation = EnabledLifecycle["operations"][number];
export type LandReconciliation = { status: "merged" | "failed"; state: WorkflowV2 } | { status: "uncertain"; reason: string };
export type ReadyReconciliation = { status: "ready" | "failed"; state: WorkflowV2 } | { status: "uncertain"; reason: string };
function open(original: unknown, operationId: string, kind: "land" | "ready"): { state: WorkflowV2; s: EnabledLifecycle; op: Operation } {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled" && state.pullRequest?.ownership === "adopted", "falta PR adoptado");
 const s = state.lifecycle, op = s.operations.find(o => o.id === operationId); lifecycleAssert(op?.kind === kind && op.status !== "confirmed", `no hay un ${kind} sin cerrar`);
 return { state, s, op };
}
function close(state: WorkflowV2, s: EnabledLifecycle, op: Operation, externalId: string, outcome: "succeeded" | "failed", activity: string, at: string): WorkflowV2 {
 const lifecycle = confirmLifecycleOperation(s, { operationId: op.id, correlationId: op.correlationId, subjectId: op.subjectId, targetId: op.targetId, verifiedSubjectId: outcome === "succeeded" ? op.subjectId : null, externalId: externalId.slice(0, 256), outcome, at });
 return parseWorkflow(JSON.stringify({ ...state, lifecycle, revision: state.revision + 1, activity }));
}
const sameIdentity = (pull: unknown, request: { pr: number; repo: string; branch: string; base: string }): boolean => Value.Check(PullSchema, pull) && pull.number === request.pr && pull.head.ref === request.branch && pull.base.ref === request.base
 && pull.base.repo.full_name.toLowerCase() === request.repo && pull.head.repo?.full_name.toLowerCase() === request.repo;
/** `observed` puede ser undefined sólo si el Land nunca reclamó el merge (no hay nada que leer: no salió). */
export function reconcileLandOperation(original: unknown, operationId: string, observed: unknown, at: string): LandReconciliation {
 const { state, s, op } = open(original, operationId, "land"), request = op.landRequest;
 if (!request) return { status: "failed", state: close(state, s, op, `merge:${operationId}:sin-envio`, "failed", "El merge no salió: nunca reclamó su envío. /omi-work land lo vuelve a pedir con tu sí", at) };
 if (mergedPull(observed, request) && Value.Check(PullSchema, observed)) {
  const confirmed = close(state, s, op, `merge:${request.pr}:${request.headSha}`, "succeeded", "Merge confirmado por lectura del PR/SHA", at);
  return { status: "merged", state: acceptObservedMerge(confirmed, observed, { source: "operation", operationId, at }) };
 }
 if (!sameIdentity(observed, request) || !Value.Check(PullSchema, observed)) return { status: "uncertain", reason: "La lectura del PR es inválida o de otro PR/rama/base: sigue incierto y no se repite el merge. Repetí /omi-work land para releer" };
 if (observed.merged) return { status: "uncertain", reason: `El PR figura mergeado con otro HEAD (${observed.head.sha.slice(0, 12)}) que el del merge pedido (${request.headSha.slice(0, 12)}): sigue incierto y no se repite el merge. Revisalo a mano` };
 return { status: "failed", state: close(state, s, op, `merge:${request.pr}:no-mergeado`, "failed", "El merge no ocurrió: el PR sigue sin mergear. /omi-work land lo vuelve a pedir con tu sí", at) };
}
export function reconcileReadyOperation(original: unknown, operationId: string, observed: unknown, at: string): ReadyReconciliation {
 const { state, s, op } = open(original, operationId, "ready"), request = op.readyRequest;
 if (!request) return { status: "failed", state: close(state, s, op, `ready:${operationId}:sin-envio`, "failed", "El paso a listo no salió: nunca reclamó su envío. /omi-work land lo vuelve a pedir", at) };
 if (!sameIdentity(observed, request) || !Value.Check(PullSchema, observed) || observed.merged || observed.state !== "open" || observed.head.sha !== request.headSha)
  return { status: "uncertain", reason: "El PR cambió (HEAD, estado o identidad) o la lectura es inválida: sigue incierto y no se repite el paso a listo. Repetí /omi-work land para releer" };
 if (!observed.draft) return { status: "ready", state: close(state, s, op, `ready:${request.pr}:${request.headSha}`, "succeeded", "Draft→ready observado; ningún permiso de merge", at) };
 return { status: "failed", state: close(state, s, op, `ready:${request.pr}:sigue-draft`, "failed", "El PR sigue en draft. /omi-work land lo vuelve a pedir", at) };
}
