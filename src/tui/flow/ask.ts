// Las preguntas de OMI a la persona cuando una perilla de `.omi/flow.json` está en false (#133): `auto` antes de un step,
// `auto_review` antes de cada revisión y `auto_fix` antes de cada corrección (#143). La persona decide sin cortar el flujo.
// Todas son de sí o no, y sus opciones y lo que hace cada una están acá (#148): los textos de cada pregunta, en quien la hace.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowSession } from "./session.ts";

/** Las pausas que salen de la pregunta de un step: retomar con /omi-flow es el sí a esa pregunta. */
export const PAUSED_BY_PERSON = "Pausado por la persona", CLOSED_QUESTION = "Se cerró la confirmación sin elegir", NO_SCREEN = "pide confirmación y esta sesión no tiene pantalla";
/** Las pausas que salen de una pregunta de `disambiguation` (intake.ts): Esc, o una pregunta sin pantalla donde hacerla. Retomar con /omi-flow la vuelve a hacer. */
export const CLOSED_ASK = "Se cerró la pregunta sin responder", ASK_NO_SCREEN = "tiene una pregunta para vos y esta sesión no tiene pantalla para hacerla";

/** Las opciones de toda pregunta, y lo que dice abajo de ella en la TUI. */
const YES = "Sí", YES_WITH_NOTE = "Sí, con una indicación", NO = "No", ESC_HINT = "Esc pausa";

/** Cómo es la pregunta. note: suma «Sí, con una indicación», que sigue con su texto. optional: el flujo sigue sin lo que se
 * pregunta, así que «No» lo saltea; si no, «No» pausa. En las dos, Esc pausa. */
export interface Question { note?: boolean; optional?: boolean }
/** yes: Sí (o Sí, con una indicación); skip: No a una pregunta optativa; stop: el flujo quedó pausado. */
export type Answer = "yes" | "skip" | "stop";

/** Pregunta Sí o No. «Sí, con una indicación» sigue con su indicación, que queda anotada para `step`; «No» pausa o saltea según
 * la pregunta, y cerrar el diálogo, o el campo de la indicación, pausa. Mientras pregunta, el panel de trabajo se baja: la pregunta es lo que espera a la persona. */
export async function ask(session: FlowSession, ctx: ExtensionContext, step: string, title: string, question: Question, signal: AbortSignal): Promise<Answer> {
	if (!ctx.hasUI) { await session.pause(ctx, `${step} ${NO_SCREEN}`); return "stop"; }
	// El flujo esperó la respuesta: lo que sigue arranca su reloj de cero.
	return session.withoutPanel(ctx, () => choose(session, ctx, step, title, question, signal), true);
}

/** Pregunta por un step entero: el sí queda guardado y retomarlo no vuelve a preguntar. `planVersion` es la versión mostrada en «¿Implemento este plan?». */
export async function confirm(session: FlowSession, ctx: ExtensionContext, step: string, title: string, question: Question, signal: AbortSignal, planVersion?: number): Promise<boolean> {
	const yes = await ask(session, ctx, step, title, question, signal) === "yes";
	if (yes) await session.save((s) => {
		s.approved = step;
		if (planVersion !== undefined) s.approvedPlanVersion = planVersion;
	});
	return yes;
}

async function choose(session: FlowSession, ctx: ExtensionContext, step: string, title: string, question: Question, signal: AbortSignal): Promise<Answer> {
	const options = [YES, ...(question.note ? [YES_WITH_NOTE] : []), NO];
	for (;;) {
		// Pudo esperar en la fila detrás del campo de c mientras la persona soltaba el flujo.
		signal.throwIfAborted();
		// El título lo copian Herdr (al mensaje de blocked) y los clientes RPC, donde Esc no es una tecla de la pregunta: el aviso va sólo en la TUI.
		const choice = await ctx.ui.select(ctx.mode === "tui" ? `${title}\n${ESC_HINT}` : title, options, { signal });
		signal.throwIfAborted();
		if (choice === YES) return "yes";
		if (choice === NO && question.optional) return "skip";
		if (choice === YES_WITH_NOTE) {
			const where = step === "pr" ? "Tu indicación para el Implementador (la recibe en la corrección)" : step === "plan" ? "Tu indicación para el Planificador (la recibe con el plan)" : "Tu indicación para el step (también va en el cuerpo del PR)";
			const typed = await ctx.ui.input(where, "Ej.: sí, pero sin tocar la API", { signal });
			signal.throwIfAborted();
			// Esc en el campo (undefined) es cerrar la pregunta: pausa. Una indicación vacía vuelve a las opciones.
			if (typed === undefined) { await session.pause(ctx, CLOSED_QUESTION); return "stop"; }
			const text = typed.trim();
			if (!text) continue;
			await session.save((s) => { s.indications.push({ at: session.now(), step, text: text.slice(0, 8000), delivered: false }); });
			return "yes";
		}
		await session.pause(ctx, choice === NO ? PAUSED_BY_PERSON : CLOSED_QUESTION);
		return "stop";
	}
}
