// Reconciliar un push reclamado: lee el PR y el ref remoto, espera a que la API del PR alcance al ref y cierra. Nunca empuja.
import { parseWorkflow } from "./model.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import type { CorrectionPushRequest } from "./correction-schema.ts";
import type { RemoteBranch } from "./fixed-git-push.ts";
import { reconcileCorrectionPush, type PushReconciliation } from "./correction-push.ts";
export interface PushReconcileDeps {
 signal: AbortSignal; at: () => string;
 readPr: (signal: AbortSignal) => Promise<unknown>; readRemote: (request: CorrectionPushRequest, signal: AbortSignal) => Promise<RemoteBranch>;
 /** Esperas entre relecturas del PR cuando el ref remoto ya tiene el push y la API todavía no. */
 delays: readonly number[]; wait: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}
export async function reconcilePushByRemote(original: unknown, operationId: string, deps: PushReconcileDeps): Promise<PushReconciliation & { observed: unknown; remote: RemoteBranch }> {
 const state = parseWorkflow(JSON.stringify(original)); lifecycleAssert(state.lifecycle.status === "enabled", "lifecycle deshabilitado");
 const request = state.lifecycle.operations.find(o => o.id === operationId)?.pushRequest; lifecycleAssert(request, "no hay un push reclamado sin cerrar");
 let observed = await deps.readPr(deps.signal), remote = await deps.readRemote(request, deps.signal); deps.signal.throwIfAborted();
 let result = reconcileCorrectionPush(state, operationId, observed, deps.at(), remote);
 for (const delay of deps.delays) {
  if (result.status !== "uncertain" || result.retry !== "api") break;
  await deps.wait(delay, deps.signal);
  try { observed = await deps.readPr(deps.signal); } catch { continue; } // Releer siempre es seguro: una lectura que falla no cambia nada.
  deps.signal.throwIfAborted(); result = reconcileCorrectionPush(state, operationId, observed, deps.at(), remote);
 }
 return { ...result, observed, remote };
}
