// Las preguntas de OMI a la persona cuando una perilla de `.omi/flow.json` está en false (#133): `auto` antes de un step,
// `auto_review` antes de cada revisión y `auto_fix` antes de cada corrección (#143). La persona decide sin cortar el flujo.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { FlowSession } from "./session.ts";

/** Las pausas que salen de la pregunta de un step: retomar con /omi-flow es el sí a esa pregunta. */
export const PAUSED_BY_PERSON = "Pausado por la persona", CLOSED_QUESTION = "Se cerró la confirmación sin elegir", NO_SCREEN = "pide confirmación y esta sesión no tiene pantalla";

export type Choice = "Seguir" | "Comentar" | "Saltar" | "Pausar";
/** yes: Seguir (o Comentar, que sigue con su indicación); skip: Saltar; stop: el flujo quedó pausado. */
export type Answer = "yes" | "skip" | "stop";

/** Pregunta con las opciones dadas. Comentar sigue con su indicación, que queda anotada para `step`; cerrar el diálogo pausa.
 * Mientras pregunta, el panel de trabajo se baja: la pregunta es lo que espera a la persona. */
export async function ask(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<Answer> {
	if (!ctx.hasUI) { await session.pause(ctx, `${step} ${NO_SCREEN}`); return "stop"; }
	// El flujo esperó la respuesta: lo que sigue arranca su reloj de cero.
	return session.withoutPanel(ctx, () => choose(session, ctx, step, title, options, signal), true);
}

/** Pregunta por un step entero: el sí queda guardado y retomarlo no vuelve a preguntar. */
export async function confirm(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<boolean> {
	const yes = await ask(session, ctx, step, title, options, signal) === "yes";
	if (yes) await session.save((s) => { s.approved = step; });
	return yes;
}

async function choose(session: FlowSession, ctx: ExtensionContext, step: string, title: string, options: Choice[], signal: AbortSignal): Promise<Answer> {
	for (;;) {
		// Pudo esperar en la fila detrás del campo de c mientras la persona soltaba el flujo.
		signal.throwIfAborted();
		const choice = await ctx.ui.select(title, options, { signal });
		signal.throwIfAborted();
		if (choice === "Seguir") return "yes";
		if (choice === "Saltar") return "skip";
		if (choice === "Comentar") {
			const text = (await ctx.ui.input(step === "pr" ? "Tu indicación para el Implementador (la recibe en la corrección)" : "Tu indicación para el step (también va en el cuerpo del PR)", "Ej.: sí, pero sin tocar la API", { signal }))?.trim();
			signal.throwIfAborted();
			if (!text) continue;
			await session.save((s) => { s.indications.push({ at: session.now(), step, text: text.slice(0, 8000), delivered: false }); });
			return "yes";
		}
		await session.pause(ctx, choice === "Pausar" ? PAUSED_BY_PERSON : CLOSED_QUESTION);
		return "stop";
	}
}
