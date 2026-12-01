// Puertos reales del rollback GHA (#115): el workflow de rollback del destino resuelto en GitHub, sus runs por
// workflow_dispatch y el recibo omi-ship-v1 del artefacto. Datos externos no eligen comandos, URLs ni credenciales.
// GHA no tiene verificador de health/version propio: sin `verifyProbes`, rollbackGhaTarget no lo da por recuperado.
import { setTimeout as sleep } from "node:timers/promises";
import { Value } from "typebox/value";
import type { GitHubReadClient } from "./lifecycle-github-read.ts";
import { GhaRunSchema } from "./gha-review-contract.ts";
import { trustedWorkflow } from "./github-workflow-reference.ts";
import { shipArtifact, type GhaShipIOOptions } from "./gha-ship-io.ts";
import { ghaRecoveryContext, type GhaRecoveryDeps } from "./gha-recovery.ts";
import { GhaRollbackRequestSchema, type GhaRollbackRequest } from "./recovery-schema.ts";
import type { GhaShipDeps } from "./ship-context.ts";
import { readWorkflow, updateWorkflow } from "./store.ts";
import { githubChecked } from "./lifecycle-github-schema.ts";
import { lifecycleAssert } from "./lifecycle-invariants.ts";
import { sameData } from "./lifecycle-value.ts";

export interface GhaRollbackIOOptions extends Pick<GhaShipIOOptions, "runner" | "now" | "downloadArtifact"> {
	client: GitHubReadClient; signal: AbortSignal; timeoutSeconds: number; wait?: GhaRecoveryDeps["wait"];
	beforeDispatch?: GhaRecoveryDeps["beforeDispatch"]; verifyProbes?: GhaRecoveryDeps["verifyProbes"]; recordRequest?: GhaRecoveryDeps["recordRequest"];
}
/** Claim durable del rollback antes del dispatch: guarda el request en la operación rollback, una sola vez. Si ya hay
 * uno, o el trabajo cambió desde la reserva, falla y el rollback sólo observa: nunca redispara. */
export async function persistGhaRollbackRequest(original: unknown, operationId: string, store: Omit<NonNullable<GhaShipDeps["workflowStore"]>, "operationId">, request: GhaRollbackRequest): Promise<void> {
	const current = await readWorkflow(store.checkout, store.issue); lifecycleAssert(current, "trabajo perdido");
	await (store.persist ?? updateWorkflow)(store.checkout, store.issue, current.revision, saved => {
		const c = ghaRecoveryContext(saved, operationId), expected = ghaRecoveryContext(original, operationId);
		// La operación del estado que se guarda: la de `c.op` sale de otro parse.
		const op = c.s.operations.find(o => o.id === operationId);
		lifecycleAssert(op && c.state.status === "active" && c.s.stage === "ship" && op.status === "pending" && !op.recoveryRequest && op.configHash === c.s.pinHash && c.s.currentSubject === c.sub.id && sameData(c.op, expected.op) && sameData(c.baseline, expected.baseline) && c.state.source.hash === expected.state.source.hash
			&& Value.Check(GhaRollbackRequestSchema, request) && request.operationId === op.id && request.correlationId === op.correlationId && request.baselineId === c.baseline.id, "claim rollback existente/obsoleto: sólo observar");
		op.recoveryRequest = structuredClone(request); return { ...c.state, revision: c.state.revision + 1 };
	});
}
export function createGhaRollbackPorts(original: unknown, operationId: string, options: GhaRollbackIOOptions): GhaRecoveryDeps {
	const c = ghaRecoveryContext(original, operationId), client = options.client, rollback = c.rollback; lifecycleAssert(client.repo === c.s.root.repo, "cliente ajeno al rollback");
	let workflow: Awaited<ReturnType<typeof trustedWorkflow>> | undefined;
	const getWorkflow = async (signal: AbortSignal, refresh = false) => {
		if (c.op.recoveryRequest && !refresh) return c.op.recoveryRequest.workflow;
		if (refresh) workflow = undefined;
		return workflow ??= await trustedWorkflow(client, rollback.workflow, rollback.ref, signal);
	};
	// El run se crea después de reservar el rollback: se listan los de 5 minutos antes en adelante, para acotar la colección.
	const reservedAt = Date.parse(c.op.history[0]?.at ?? "");
	return {
		signal: options.signal, timeoutSeconds: options.timeoutSeconds, now: options.now ?? (() => performance.now()), wait: options.wait ?? ((ms, signal) => sleep(ms, undefined, { signal })), workflow: getWorkflow,
		...(options.runner ? { runner: options.runner } : {}), ...(options.beforeDispatch ? { beforeDispatch: options.beforeDispatch } : {}), ...(options.verifyProbes ? { verifyProbes: options.verifyProbes } : {}), ...(options.recordRequest ? { recordRequest: options.recordRequest } : {}),
		async listRuns(signal) {
			const wf = await getWorkflow(signal), query = new URLSearchParams({ branch: rollback.ref.replace(/^refs\/(?:heads|tags)\//, ""), event: "workflow_dispatch" });
			if (Number.isFinite(reservedAt)) query.set("created", `>=${new Date(reservedAt - 300000).toISOString()}`);
			return client.collection(`repos/${client.repo}/actions/workflows/${wf.id}/runs?${query}`, GhaRunSchema, signal, "workflow_runs");
		},
		loadReceipt: (run, request, signal) => { const r = githubChecked(GhaRunSchema, run); return shipArtifact(client, r, `omi-ship-v1-${request.correlationId}-${r.id}-${r.run_attempt}`, "ship.json", signal, options.downloadArtifact); },
	};
}
