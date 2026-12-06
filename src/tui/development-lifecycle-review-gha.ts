// Review GHA del lifecycle: dispatch + espera, reconciliación de una operación previa sin cerrar y chequeo local del material.
// Reconciliar sólo LEE el run por correlación: nunca vuelve a despachar el workflow.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowV2 } from "../harness/model.ts";
import { confirmLifecycleOperation, type EnabledLifecycle } from "../harness/lifecycle-state.ts";
import { currentLifecyclePin } from "../harness/lifecycle-budget.ts";
import { lifecycleAssert } from "../harness/lifecycle-invariants.ts";
import { recordLifecycleReview, type ReviewFacts } from "../harness/lifecycle-review-facts.ts";
import { releaseAbandonedActivities } from "../harness/lifecycle-activity-release.ts";
import { unclaimedWait } from "../harness/lifecycle-unclaimed.ts";
import { resolveGhaReviewRequest, createGhaReviewPorts } from "../harness/gha-review-io.ts";
import { startGhaReview, observeGhaReview, type GhaReviewResult } from "../harness/lifecycle-gha-review.ts";
import { explainIncompleteMaterial, fixedReviewMaterial } from "../harness/review-material.ts";
import { localReviewFits } from "../harness/lifecycle-local-review.ts";
import type { GitHubReadClient } from "../harness/lifecycle-github-read.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { noteReviewInPr, REVIEW_NOTE_RETRY } from "./development-review-comment.ts";

export type GhaReviewOutcome = { kind: "observed"; externalId: string; facts: Omit<ReviewFacts, "operationId" | "at"> } | { kind: "failed"; externalId: string; reason: string };
type Operation = EnabledLifecycle["operations"][number];
/** dispatch: reserva nueva (despacha y espera). observe: operación previa, sólo busca el run por correlación y lee su artefacto. */
export async function ghaReviewOutcome(session: DevelopmentSession, reserved: WorkflowV2, operationId: string, client: GitHubReadClient, mode: "dispatch" | "observe"): Promise<GhaReviewOutcome> {
	const s = reserved.lifecycle; lifecycleAssert(s.status === "enabled", "lifecycle deshabilitado");
	// El plazo es el del pin con que se reservó la operación, no el vigente: un pin nuevo no cambia cuánto se espera un run ya despachado.
	const pin = s.pins.find(p => p.accepted.blockHash === s.operations.find(o => o.id === operationId)?.configHash) ?? currentLifecyclePin(s);
	const signal = session.lifecycle.signal, store = { checkout: reserved.checkout, issue: reserved.source.number, operationId };
	const injected = session.lifecyclePorts.ghaReview?.(reserved, operationId);
	const request = injected?.request ?? await resolveGhaReviewRequest(reserved, operationId, client, signal);
	const ports = injected?.ports ?? createGhaReviewPorts(request, { client, timeoutSeconds: pin.accepted.block.review.timeoutSeconds, signal, ...(session.githubRunner ? { runner: session.githubRunner } : {}), beforeDispatch: async () => {}, workflowStore: store });
	const result: GhaReviewResult = mode === "dispatch" ? await startGhaReview(reserved, request, ports) : await observeGhaReview(request, ports, { reconcile: {} });
	if (result.status === "unknown") throw new Error(result.reason);
	if (result.status === "failed") return { kind: "failed", externalId: `run:${result.receipt?.runId ?? result.run?.id ?? 0}:${result.receipt?.runAttempt ?? result.run?.attempt ?? 0}`, reason: result.reason };
	const gha = result.receipt; if (!gha) throw new Error(result.reason);
	return { kind: "observed", externalId: `run:${gha.runId}:${gha.runAttempt}`, facts: { provider: "gha", checks: [], findings: gha.findings.map(f => ({ externalId: f.id, text: f.message, severity: f.severity, resolved: false, outdated: false })),
		approval: { reviewer: request.workflow.path, state: gha.verdict === "pass" ? "approved" : "changes-requested", externalId: `run:${gha.runId}:${gha.runAttempt}` } } };
}
/** Antes de reservar nada: el mismo material que armaría el workflow. Si no es completo, o (proveedor local) no entra entero en la ventana del modelo,
 * no se despacha ni queda una operación incierta ni se gasta un intento. */
export async function assertReviewMaterialReady(session: DevelopmentSession, state: WorkflowV2, subject: { repo: string; number: number; headSha: string; baseSha: string }, local?: { contextWindow: number; maxTokens?: number }): Promise<void> {
	let problem: string | null;
	try {
		const material = await fixedReviewMaterial(state.checkout.root, { repo: subject.repo, pr: subject.number, headSha: subject.headSha, baseSha: subject.baseSha, correlationId: "local-material-check" }, session.lifecycle.signal);
		const bytes = Buffer.byteLength(material.prompt);
		problem = !material.complete ? explainIncompleteMaterial(material) : local && !localReviewFits(bytes, local.contextWindow, local.maxTokens) ? `el diff (${bytes} bytes) no entra entero en la ventana del modelo (${local.contextWindow} tokens); no se trunca. Elegí un modelo con más ventana` : null;
	} catch { return; } // El checkout no está en el HEAD del PR o Git no pudo leerlo: no es evidencia; lo decide el proveedor.
	if (problem) throw new Error(`${local ? "No se revisó" : "No se despachó la Review GHA"}: ${problem}. No se reservó ni gastó ningún intento.`);
}
/** Cierra una Review pending/unknown del sujeto actual leyendo, nunca repitiendo. GHA: su run por correlación (éxito o fallo). Sin request fijado
 * o con otro proveedor (github/local no tienen efecto remoto que leer) se cierra como fallida: el retry pide su sí otra vez. Siempre termina con un error si quedó fallida. */
export async function reconcileGhaReview(session: DevelopmentSession, ctx: ExtensionContext, state: WorkflowV2, prior: Operation, client: GitHubReadClient): Promise<{ operationId: string; subjectId: string }> {
	const at = () => session.now(), s = state.lifecycle; if (s.status !== "enabled") throw new Error("lifecycle deshabilitado");
	const kind = s.pins.find(p => p.accepted.blockHash === prior.configHash)?.accepted.block.review.provider.kind;
	const unclaimed = kind !== "gha" || !prior.providerRequest;
	if (unclaimed && kind === "gha") { const wait = unclaimedWait(s, prior, session.owner, Date.parse(at())); if (wait) throw new Error(wait); }
	const outcome: GhaReviewOutcome = !unclaimed ? await ghaReviewOutcome(session, state, prior.id, client, "observe")
		: kind === "gha" ? { kind: "failed", externalId: `review:${prior.id}:sin-despacho`, reason: "La Review se reservó pero nunca se despachó (no hay request fijado): no hay un run que leer" }
		: { kind: "failed", externalId: `review:${prior.id}:sin-cierre`, reason: `La Review ${kind ?? "sin proveedor"} no llegó a cerrarse (no tiene un efecto remoto que leer); se cierra como fallida y se vuelve a pedir tu sí` };
	const receipt = { operationId: prior.id, correlationId: prior.correlationId, subjectId: prior.subjectId, targetId: prior.targetId, externalId: outcome.externalId.slice(0, 256), outcome: outcome.kind === "failed" ? "failed" as const : "succeeded" as const, verifiedSubjectId: prior.subjectId, at: at() };
	await session.update(ctx, saved => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		let lifecycle = confirmLifecycleOperation(saved.lifecycle, receipt);
		if (outcome.kind === "observed") lifecycle = recordLifecycleReview(lifecycle, { ...outcome.facts, operationId: prior.id, at: at() });
		// La actividad que abrió un proceso muerto para esta operación no se cierra sola: se cierra ahora que la operación está cerrada.
		return { ...saved, lifecycle: releaseAbandonedActivities(lifecycle, session.owner) };
	});
	if (outcome.kind === "failed") throw new Error(`La Review ${prior.id} quedó cerrada como fallida: ${outcome.reason}. Repetí /omi-work review.`);
	// Reconciliada con su recibo, se anota en el PR como cualquier Review de OMI.
	await noteReviewInPr(session, ctx, { operationId: prior.id, retry: REVIEW_NOTE_RETRY });
	return { operationId: prior.id, subjectId: prior.subjectId };
}
