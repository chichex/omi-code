// Qué hace Ship cuando una entrega falla de forma confirmada (#115), según «Si la entrega falla» del destino. Puro.
// Frenar pausa con el motivo. Fix-forward abre un issue con el arreglo: un PR nuevo que pasa por todo el proceso.
// Rollback necesita la versión previa capturada antes del Ship; sin ella, frena y dice por qué. Nunca repite la entrega.
import { parseWorkflow } from "./model.ts";
import { currentLifecyclePin } from "./lifecycle-budget.ts";
import { recoveryPlan } from "./recovery-plan.ts";

export type ShipRecoveryStep =
	| { kind: "stop"; reason: string }
	| { kind: "fix-forward"; mode: "ask" | "auto"; title: string; body: string; reason: string };

export function shipRecoveryStep(original: unknown, deliveryId: string): ShipRecoveryStep {
	const plan = recoveryPlan(original, deliveryId);
	if (plan.action !== "fix-forward") return { kind: "stop", reason: plan.action === "rollback" ? `${plan.reason}. El rollback automático todavía no está conectado: frena sin compensar` : plan.reason };
	const state = parseWorkflow(JSON.stringify(original));
	if (state.lifecycle.status !== "enabled") return { kind: "stop", reason: "lifecycle deshabilitado" };
	const s = state.lifecycle, delivery = s.deliveries?.find((d) => d.id === deliveryId), target = currentLifecyclePin(s).accepted.block.ship.targets.find((t) => t.id === delivery?.targetId);
	const merge = s.merges?.at(-1), number = s.subjects.find((x) => x.id === s.currentSubject)?.number;
	if (!delivery || !target || !merge) return { kind: "stop", reason: "Falta el fallo, el destino o el merge para el fix-forward" };
	const title = `Fix-forward: la entrega de ${target.id} falló tras el PR #${number}`.slice(0, 250);
	const body = [`La entrega del merge ${merge.mergeSha.slice(0, 12)} (PR #${number}) en el destino \`${target.id}\` falló:`, "", `> ${delivery.result.reason.slice(0, 2000) || "sin detalle"}`, "",
		`El arreglo va en un PR nuevo que pasa por todo el proceso (Foundations: «Si la entrega falla» = fix-forward). El PR #${number} queda mergeado; no se reabre.`, "", `Issue original: #${state.source.number}.`].join("\n");
	return { kind: "fix-forward", mode: target.onFailure.mode, title, body, reason: plan.reason };
}
