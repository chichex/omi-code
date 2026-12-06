// Al rendirse = seguir (#115): sin rondas o sin presupuesto, los hallazgos que quedan pasan a Land anotados en el PR.
// Sólo cambia disposiciones del ledger: Land sigue comprobando checks, reglas de GitHub y su propio permiso.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { confirmLifecycleOperation, disposeLifecycleFinding, type EnabledLifecycle } from "../harness/lifecycle-state.ts";
import { findingItem, itemizedDetail } from "../harness/autonomy.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { decideAlone } from "./development-autonomy.ts";
import { enabledWork } from "./development-lifecycle.ts";

const SETTLED = ["corrected", "refuted-with-evidence", "deferred"];
/** Los hallazgos del HEAD actual sin una disposición que los cierre. */
export function openFindings(s: EnabledLifecycle): EnabledLifecycle["ledger"] {
	return s.ledger.filter((f) => {
		const o = f.observations.at(-1), d = f.dispositions.at(-1);
		return !(d && o && d.subjectId === s.currentSubject && d.observationHash === o.hash && d.observationSequence === f.observations.length && SETTLED.includes(d.status));
	});
}
/** La Review no corrió y no quedan intentos: este sujeto sigue a Land sin Review, anotado en el PR. */
export async function skipReview(session: DevelopmentSession, ctx: ExtensionContext): Promise<void> {
	const { s } = enabledWork(session, ctx), op = s.operations.findLast((o) => o.kind === "review" && o.subjectId === s.currentSubject);
	const reason = "Al rendirse = seguir: la Review no corrió y no quedan intentos";
	await session.update(ctx, (saved) => {
		if (saved.lifecycle.status !== "enabled" || !saved.lifecycle.currentSubject) throw new Error("lifecycle deshabilitado");
		const lifecycle = { ...saved.lifecycle, reviewSkips: [...(saved.lifecycle.reviewSkips ?? []), { subjectId: saved.lifecycle.currentSubject, operationId: op?.id ?? "sin-operación", reason, at: session.now() }].slice(-100) };
		return { ...saved, lifecycle };
	});
	await decideAlone(session, ctx, { brake: "review-failed", rule: "rendirse", choice: "seguir a Land sin Review", detail: `${reason} (${op?.id ?? "sin operación"})` });
}
/** Acción incierta = repetir: la operación que no se pudo leer se da por fallida; Intentos la repite con su propio permiso. */
export async function assumeFailed(session: DevelopmentSession, ctx: ExtensionContext, operationId: string): Promise<void> {
	await session.update(ctx, (saved) => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		const op = saved.lifecycle.operations.find((o) => o.id === operationId);
		if (!op || op.status !== "unknown") throw new Error("La operación ya no está incierta: se relee antes de repetir");
		return { ...saved, lifecycle: confirmLifecycleOperation(saved.lifecycle, { operationId, correlationId: op.correlationId, subjectId: op.subjectId, targetId: op.targetId, externalId: `assumed-failed:${operationId}`.slice(0, 256), outcome: "failed", verifiedSubjectId: null, at: session.now() }) };
	});
	await decideAlone(session, ctx, { brake: "uncertain", rule: "incierta", choice: "darla por fallida y repetirla", detail: `${operationId}: GitHub no dejó leer cómo terminó` });
}
export async function deferRemaining(session: DevelopmentSession, ctx: ExtensionContext, reason: "rounds-exhausted" | "budget-exhausted"): Promise<void> {
	const { s } = enabledWork(session, ctx), open = openFindings(s), why = reason === "rounds-exhausted" ? "se agotaron las rondas de corrección" : "se agotó el presupuesto del lifecycle";
	if (open.length) await session.update(ctx, (saved) => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		let lifecycle = saved.lifecycle;
		for (const f of open) lifecycle = disposeLifecycleFinding(lifecycle, { findingId: f.id, subjectId: s.currentSubject, observationHash: f.observations.at(-1)!.hash, status: "deferred", evidenceIds: [], reason: `Al rendirse = seguir: ${why}; queda anotado en el PR`, at: session.now() });
		return { ...saved, lifecycle };
	});
	// Un ítem por hallazgo, con su nombre corto, severidad y una línea: el comentario del PR los muestra como lista.
	const title = open.length === 1 ? "Queda 1 hallazgo anotado en el PR, para después del merge:" : `Quedan ${open.length} hallazgos anotados en el PR, para después del merge:`;
	const detail = open.length ? itemizedDetail(`${why}.`, title, open.map(findingItem)) : `${why}; no quedaban hallazgos abiertos.`;
	await decideAlone(session, ctx, { brake: reason, rule: "rendirse", choice: "pasar a Land con los hallazgos que quedan anotados", detail });
}
