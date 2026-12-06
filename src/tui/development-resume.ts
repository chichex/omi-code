// Reanudar un trabajo pausado. /omi-work resume y un mensaje de la persona con el trabajo pausado pasan por las
// mismas comprobaciones. Pedido del dueño (2026-11-28), tras #102: escribir en el chat no reanudaba nada y la
// persona tenía que saber que existía /omi-work resume.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Workflow } from "../harness/model.ts";
import { unsettledHint } from "../harness/lifecycle-unsettled.ts";
import type { DevelopmentSession } from "./development-session.ts";

export const RESUME_CHOICE = "Reanudar";
export const KEEP_PAUSED_CHOICE = "Seguir pausado";
const PAUSE_PREFIX = "pause: ";
const MAX_REASON = 300;
// El motivo lo escribió el modelo o la persona: sin controles ni secuencias de terminal, y acotado para el título.
const plain = (value: string) => value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();

/** Pin de Foundations, el estado guardado vigente y el issue contra GitHub. false si el pedido cambió: vuelve a Explorar. */
export async function resumeWork(session: DevelopmentSession, ctx: ExtensionContext): Promise<boolean> {
	await session.foundations.pin(ctx);
	await session.restore(ctx, true); session.current(ctx);
	if (!session.offline && !(await session.fresh(ctx))) return false;
	if (session.state?.status === "paused") await session.apply({ type: "resume" }, ctx);
	// Reanudar no toca el lifecycle: lo que quedó sin cerrar lo reconcilia el comando de su etapa, y se dice cuál.
	const hint = session.state?.version === 2 ? unsettledHint(session.state.lifecycle) : null;
	if (hint) ctx.ui.notify(hint, "info");
	return true;
}

// El reducer guarda el motivo de la pausa en activity e historial, no en un campo propio.
function pauseReason(state: Workflow): string {
	const entry = state.history.findLast((h) => h.activity.startsWith(PAUSE_PREFIX));
	const reason = plain(entry?.activity.slice(PAUSE_PREFIX.length) || state.blockedReason).replace(/\.+$/, "") || "sin motivo guardado";
	return reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1)}…` : reason;
}

/** `after`: lo que hace el host cuando cambia el estado (las tools del turno). */
export function offerResumeOnInput(pi: ExtensionAPI, session: DevelopmentSession, after: () => void): void {
	// Pi espera a cada handler de input antes de que el mensaje llegue al modelo: la respuesta de la UI decide el turno.
	pi.on("input", async (event, ctx) => {
		// Sólo un mensaje de la persona y con la sesión libre: uno en cola o de una extensión no abre un diálogo.
		if (event.source === "extension" || event.streamingBehavior || !ctx.hasUI || !ctx.isIdle() || ctx.hasPendingMessages()) return;
		const state = session.state;
		// Un harness bloqueado (estado ajeno o atrasado) se recupera sólo con /omi-work resume.
		if (!state || session.lockedReason || state.status !== "paused") return;
		const issue = state.source.number;
		const signal = session.lifecycle.signal;
		session.emit(`Esperando respuesta · reanudar #${issue}`, "person");
		let choice: string | undefined;
		const hint = state.version === 2 ? unsettledHint(state.lifecycle) : null;
		try { choice = await ctx.ui.select(`El trabajo #${issue} está pausado: ${pauseReason(state)}. ${hint ? `${hint} ` : ""}¿Reanudar?`, [RESUME_CHOICE, KEEP_PAUSED_CHOICE], { signal }); }
		finally { session.emit(); }
		if (choice !== RESUME_CHOICE || signal.aborted) return;
		try { await resumeWork(session, ctx); }
		catch (error) { ctx.ui.notify(`No se reanudó el trabajo #${issue}: ${error instanceof Error ? error.message : "error"}. El mensaje sigue igual; reintentá con /omi-work resume.`, "warning"); }
		after();
	});
}
