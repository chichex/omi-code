// verified del agente. En una ronda post-PR lleva lo que el corrector declaró de cada hallazgo (corrected o refuted con
// motivo); si refutó todo y no commiteó nada, cierra la ronda sin HEAD nuevo ni push. Fuera de una ronda, lo de siempre.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { inspectCheckout } from "../harness/git.ts";
import { transition } from "../harness/state.ts";
import { currentCorrection } from "../harness/execution-scope.ts";
import { declaredFindings, type DeclaredInput } from "../harness/correction-findings.ts";
import { closeRefutedPostPrCorrection, declarePostPrCorrection } from "../harness/lifecycle-corrections.ts";
import { noteRefutedFindings, REFUTED_NOTE_RETRY } from "./development-refuted-note.ts";
import type { DevelopmentSession } from "./development-session.ts";

const DIRTY = "Verificar requiere el cambio commiteado y limpio";
/** Valida la declaración antes de mirar Git: un rechazo dice qué ids faltan o sobran y no guarda nada. */
export async function registerVerified(session: DevelopmentSession, ctx: ExtensionContext, findings: readonly DeclaredInput[] | undefined, signal?: AbortSignal): Promise<void> {
	const state = session.current(ctx), declared = declaredFindings(state, findings);
	const snapshot = await inspectCheckout(state.checkout, session.runner, signal);
	const round = currentCorrection(state);
	if (!declared || round?.status !== "coding") {
		if (!snapshot.clean) throw new Error(DIRTY);
		await session.apply({ type: "verified", fingerprint: snapshot.fingerprint }, ctx);
		return;
	}
	if (state.steps.find((s) => s.id === round.stepId)?.status !== "done") {
		const corrected = declared.filter((d) => d.disposition === "corrected").map((d) => d.id);
		if (corrected.length) throw new Error(`verified rechazado: declaraste corregido ${corrected.join(", ")}, pero el ${round.stepId} de la ronda no tiene commit. Terminá el paso con rojo, verde y commit, o refutalo con reason.`);
		if (!snapshot.clean) throw new Error("Refutar todo cierra la ronda sin commit y el checkout tiene cambios: deshacelos con edit, o commitealos en el C con rojo y verde.");
		// Lo refutado no deja pasar más que Al rendirse; sin poder leer la regla, espera a una persona.
		const giveUp = (await session.foundations.rules(ctx, state).catch(() => undefined))?.rendirse;
		await session.update(ctx, (saved) => closeRefutedPostPrCorrection(declarePostPrCorrection(saved, round.operationId, declared), round.operationId, { head: snapshot.head, fingerprint: snapshot.fingerprint, clean: snapshot.clean }, session.now(), giveUp));
		ctx.ui.notify(`Ronda cerrada sin commit: el corrector refutó ${declared.length === 1 ? "el hallazgo" : `los ${declared.length} hallazgos`}. No hay push; lo que sigue depende de cómo quedó cada uno.`, "info");
		await noteRefutedFindings(session, ctx, { operationId: round.operationId, retry: REFUTED_NOTE_RETRY });
		return;
	}
	if (!snapshot.clean) throw new Error(DIRTY);
	// La declaración y el verified van juntos: si Verificar rechaza, no queda una declaración suelta.
	await session.update(ctx, (saved) => transition(declarePostPrCorrection(saved, round.operationId, declared), { type: "verified", fingerprint: snapshot.fingerprint }, session.now()));
}
