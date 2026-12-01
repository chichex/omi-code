// Al rendirse antes del PR (#115): con las vueltas agotadas y sólo un blocker de seguridad frenando, «seguir» acepta el riesgo,
// lo anota y deja publicar. Con «salvo un blocker de security» o «frenar», espera a una persona como siempre.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EXHAUSTED } from "../harness/state.ts";
import { executionReviews } from "../harness/execution-scope.ts";
import { latestSecurity, unacceptedBlockers } from "../harness/security-blockers.ts";
import { inspectCheckout } from "../harness/git.ts";
import { keepsGoing } from "../harness/process-rules.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { decideAlone } from "./development-autonomy.ts";

/** Devuelve la nota para el agente, o undefined si no correspondía. Un rojo no se publica: sigue esperando a una persona. */
export async function giveUpBeforePr(session: DevelopmentSession, ctx: ExtensionContext): Promise<string | undefined> {
	const state = session.current(ctx);
	if (state.version !== 2 || state.blockedReason !== EXHAUSTED || state.phase !== "verify") return undefined;
	if (!keepsGoing(await session.foundations.rules(ctx, state), true)) return undefined;
	const snapshot = await inspectCheckout(state.checkout, session.runner, session.lifecycle.signal);
	if (!snapshot.clean) return undefined;
	const findings = unacceptedBlockers(state, latestSecurity(executionReviews(state), snapshot.fingerprint));
	if (!findings.length) return "Se agotaron las vueltas con un D o un gate en rojo: Al rendirse no publica un rojo; decide una persona.";
	await session.apply({ type: "risk_accepted", fingerprint: snapshot.fingerprint, findings, reason: "Al rendirse = seguir (Foundations): OMI aceptó el riesgo al agotar las vueltas; queda anotado en el PR" }, ctx);
	await decideAlone(session, ctx, { brake: "security-blocker", rule: "rendirse", choice: "aceptar el riesgo de seguridad y publicar", detail: findings.join(" · ").slice(0, 1900) });
	return "Al rendirse = seguir: OMI aceptó el riesgo del blocker de seguridad y lo anotó. Seguí con verified y publicá el PR draft.";
}
