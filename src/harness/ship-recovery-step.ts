// Qué hace Ship cuando una entrega falla de forma confirmada (#115), según «Si la entrega falla» del destino. Puro.
// Frenar pausa con el motivo. Fix-forward abre un issue con el arreglo: un PR nuevo que pasa por todo el proceso.
// Rollback vuelve a la versión previa capturada antes del Ship (sólo GHA); sin ella, frena y dice por qué. Nunca repite la entrega.
import { parseWorkflow } from "./model.ts";
import { currentLifecyclePin } from "./lifecycle-budget.ts";
import { recoveryPlan } from "./recovery-plan.ts";

export type ShipRecoveryStep =
	| { kind: "stop"; reason: string }
	| { kind: "fix-forward"; mode: "ask" | "auto"; title: string; body: string; reason: string }
	| { kind: "rollback"; mode: "ask" | "auto"; targetId: string; previousCommitSha: string; title: string; description: string; reason: string };

function failure(original: unknown, deliveryId: string) {
	try {
		const state = parseWorkflow(JSON.stringify(original)); if (state.lifecycle.status !== "enabled") return undefined;
		const s = state.lifecycle, delivery = s.deliveries?.find((d) => d.id === deliveryId), target = currentLifecyclePin(s).accepted.block.ship.targets.find((t) => t.id === delivery?.targetId);
		const baseline = s.recoveryBaselines?.findLast((b) => b.subjectId === delivery?.subjectId && b.targetId === target?.id && b.configHash === s.pinHash);
		return { state, s, delivery, target, baseline, merge: s.merges?.at(-1), number: s.subjects.find((x) => x.id === s.currentSubject)?.number };
	} catch { return undefined; }
}
/** `baselineProblem`: por qué no se capturó la previa antes del Ship, si se sabe; va en el motivo del freno. */
export function shipRecoveryStep(original: unknown, deliveryId: string, baselineProblem?: string): ShipRecoveryStep {
	const plan = recoveryPlan(original, deliveryId);
	if (plan.action === "stop") return { kind: "stop", reason: plan.reason };
	const f = failure(original, deliveryId);
	if (!f) return { kind: "stop", reason: plan.action === "blocked" ? plan.reason : "lifecycle deshabilitado" };
	const { state, delivery, target, baseline, merge, number } = f;
	if (plan.action === "blocked") return { kind: "stop", reason: target?.onFailure.action === "rollback" && !baseline ? `Rollback sin la versión previa capturada antes del Ship${baselineProblem ? ` (${baselineProblem})` : ""}: frena sin compensar` : plan.reason };
	if (!delivery || !target || !merge) return { kind: "stop", reason: `Falta el fallo, el destino o el merge para el ${plan.action}` };
	const failed = `La entrega del merge ${merge.mergeSha.slice(0, 12)} (PR #${number}) en el destino \`${target.id}\` falló:`, why = `> ${delivery.result.reason.slice(0, 2000) || "sin detalle"}`;
	if (plan.action === "rollback") {
		const provider = target.provider;
		if (provider.kind !== "gha" || !provider.rollback || baseline?.kind !== "gha") return { kind: "stop", reason: "El rollback de este destino no está conectado (sólo GHA con workflow de rollback): frena sin compensar" };
		const description = [failed, "", why, "", `Vuelve a ${baseline.previousCommitSha.slice(0, 12)}, la versión previa capturada antes del Ship (${baseline.deploymentId}), con ${provider.rollback.workflow}@${provider.rollback.ref}.`,
			"Recupera el servicio; no entrega el cambio. El PR queda mergeado y el lifecycle en pausa."].join("\n");
		return { kind: "rollback", mode: target.onFailure.mode, targetId: target.id, previousCommitSha: baseline.previousCommitSha, title: `Rollback de ${target.id} a la versión previa`, description, reason: plan.reason };
	}
	const title = `Fix-forward: la entrega de ${target.id} falló tras el PR #${number}`.slice(0, 250);
	const body = [failed, "", why, "",
		`El arreglo va en un PR nuevo que pasa por todo el proceso (Foundations: «Si la entrega falla» = fix-forward). El PR #${number} queda mergeado; no se reabre.`, "", `Issue original: #${state.source.number}.`].join("\n");
	return { kind: "fix-forward", mode: target.onFailure.mode, title, body, reason: plan.reason };
}
