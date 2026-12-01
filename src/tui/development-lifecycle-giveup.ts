// Al rendirse = seguir (#115): sin rondas o sin presupuesto, los hallazgos que quedan pasan a Land anotados en el PR.
// Sólo cambia disposiciones del ledger: Land sigue comprobando checks, reglas de GitHub y su propio permiso.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { disposeLifecycleFinding, type EnabledLifecycle } from "../harness/lifecycle-state.ts";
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
export async function deferRemaining(session: DevelopmentSession, ctx: ExtensionContext, reason: "rounds-exhausted" | "budget-exhausted"): Promise<void> {
	const { s } = enabledWork(session, ctx), open = openFindings(s), why = reason === "rounds-exhausted" ? "se agotaron las rondas de corrección" : "se agotó el presupuesto del lifecycle";
	if (open.length) await session.update(ctx, (saved) => {
		if (saved.lifecycle.status !== "enabled") throw new Error("lifecycle deshabilitado");
		let lifecycle = saved.lifecycle;
		for (const f of open) lifecycle = disposeLifecycleFinding(lifecycle, { findingId: f.id, subjectId: s.currentSubject, observationHash: f.observations.at(-1)!.hash, status: "deferred", evidenceIds: [], reason: `Al rendirse = seguir: ${why}; queda anotado en el PR`, at: session.now() });
		return { ...saved, lifecycle };
	});
	const list = open.map((f) => `${f.id}: ${f.observations.at(-1)?.text.slice(0, 200) ?? ""}`).join(" · ") || "sin hallazgos abiertos";
	await decideAlone(session, ctx, { brake: reason, rule: "rendirse", choice: "pasar a Land con los hallazgos que quedan anotados", detail: `${why}. ${list}` });
}
