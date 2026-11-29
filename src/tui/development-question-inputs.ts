// Datos que sólo conoce la persona: cancelar o escribir, nunca motivos ni versiones inventados.
// La captura no confirma acciones: los callers conservan su revisión, permisos y revalidaciones.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askQuestions, canAsk } from "./questions/ask.ts";

export const MAX_REASON = 2000;

async function captureText(ctx: ExtensionContext, options: { title: string; header: string; detail: string; cancel: string; maxLength?: number }, signal: AbortSignal): Promise<string | undefined> {
	const result = await askQuestions(ctx, { title: options.title, questions: [{
		id: "text", header: options.header, question: options.title, detail: options.detail,
		options: [{ label: options.cancel, description: "No se aporta ningún dato ni se continúa con esta decisión." }],
		multiSelect: false, recommended: false,
		freeText: { multiline: false, validate: (value) => options.maxLength !== undefined && value.trim().length > options.maxLength ? `El motivo es demasiado largo (más de ${options.maxLength} caracteres); resumilo.` : undefined },
	}] }, { signal });
	if (signal.aborted || result.status !== "answered") return undefined;
	const answer = result.answers[0];
	return answer?.options.length ? undefined : answer?.text?.trim() || undefined;
}

export function askReason(ctx: ExtensionContext, title: string, signal: AbortSignal): Promise<string | undefined> {
	return captureText(ctx, { title: `${title} · motivo`, header: "Motivo", detail: "Escribí el motivo para continuar. No acepta riesgos ni suma vueltas sin la confirmación anterior. Un motivo vacío no continúa.", cancel: "Cancelar", maxLength: MAX_REASON }, signal);
}

/** RPC conserva el diálogo de texto de Pi; sólo la TUI puede montar opciones propias. */
export async function askDeployedVersion(ctx: ExtensionContext, target: string, signal: AbortSignal): Promise<string | undefined> {
	const title = `Versión OMI desplegada en ${target}`;
	if (signal.aborted) return undefined;
	const version = canAsk(ctx)
		? await captureText(ctx, { title, header: "Versión", detail: "Escribí la versión desplegada que querés verificar. Sin versión no se consulta OMI.", cancel: "No verificar" }, signal)
		: (await ctx.ui.input(title, "por ejemplo 1.1.0", { signal }))?.trim();
	return signal.aborted ? undefined : version || undefined;
}
