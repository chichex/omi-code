// Al rendirse antes del PR (#115): con las vueltas agotadas, «seguir» acepta los D y gates en rojo y el blocker de seguridad,
// lo anota y deja publicar. «Salvo un blocker de security» acepta los rojos pero frena ante ese blocker. «Frenar» espera.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { EXHAUSTED } from "../harness/state.ts";
import { executionReviews } from "../harness/execution-scope.ts";
import { latestSecurity, unacceptedBlockers } from "../harness/security-blockers.ts";
import { inspectCheckout } from "../harness/git.ts";
import { latestChecks, roundRed } from "../harness/check-reds.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { decideAlone } from "./development-autonomy.ts";
import { itemizedDetail, OMI_GIVE_UP_REASON } from "../harness/autonomy.ts";
import { withoutPart } from "../harness/lens-markdown.ts";

/** Devuelve la nota para el agente, o undefined si no correspondía. */
export async function giveUpBeforePr(session: DevelopmentSession, ctx: ExtensionContext): Promise<string | undefined> {
	const state = session.current(ctx);
	if (state.version !== 2 || state.blockedReason !== EXHAUSTED || state.phase !== "verify") return undefined;
	const { rendirse } = await session.foundations.rules(ctx, state);
	if (rendirse === "frenar") return undefined;
	const snapshot = await inspectCheckout(state.checkout, session.runner, session.lifecycle.signal);
	if (!snapshot.clean) return undefined;
	const reds = latestChecks(state, snapshot.fingerprint).filter((e) => roundRed(state, e));
	const findings = unacceptedBlockers(state, latestSecurity(executionReviews(state), snapshot.fingerprint));
	// Primero los rojos: aceptar el riesgo libera las vueltas sólo si ya nada más frena el contenido.
	if (reds.length) {
		await session.apply({ type: "failures_accepted", fingerprint: snapshot.fingerprint, reason: OMI_GIVE_UP_REASON }, ctx);
		await decideAlone(session, ctx, { brake: "rounds-exhausted", rule: "rendirse", choice: "aceptar los D y gates en rojo y publicar", detail: itemizedDetail("Se agotaron las vueltas con D o gates en rojo.", "Siguen en rojo:", [...new Set(reds.map((e) => `\`${e.command}\``))]) });
	}
	if (findings.length && rendirse === "seguir") {
		await session.apply({ type: "risk_accepted", fingerprint: snapshot.fingerprint, findings, reason: OMI_GIVE_UP_REASON }, ctx);
		await decideAlone(session, ctx, { brake: "security-blocker", rule: "rendirse", choice: "aceptar el riesgo de seguridad y publicar", detail: itemizedDetail("Se agotaron las vueltas con un blocker de seguridad sin aceptar.", "Riesgos que OMI aceptó:", findings.map(withoutPart)) });
	}
	if (session.current(ctx).blockedReason === EXHAUSTED) return "Se agotaron las vueltas con un blocker de seguridad y Al rendirse lo frena: decide una persona.";
	return "Al rendirse = seguir: OMI aceptó lo que frenaba y lo anotó. Seguí con verified y publicá el PR draft.";
}
