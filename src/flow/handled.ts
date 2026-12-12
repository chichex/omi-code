// Lo que quien corrige dice de cada hallazgo al cerrar una corrección: el Implementador de `pr` (#143, `omi_flow_done`) y el Planificador de `plan` (#177, su respuesta): si lo
// corrigió o, si no, por qué, y la severidad de los comentarios de personas, que no la traen. Lógica pura.
import { opensRound, redact, type Severity } from "./findings.ts";
import type { Finding } from "./state.ts";

export interface Handled { id: string; fixed: boolean; note?: string | undefined; severity?: Severity | undefined }
/** Una ronda, de `pr` o de `plan`: lo único que mira esto son sus hallazgos. */
interface Reviewed { findings: Finding[] }

/** Lo que le falta a lo que se dijo de los hallazgos de la ronda: cada uno que abrió la ronda tiene que estar, una sola vez. Lo que no corrigió lleva su motivo, y un
 * comentario de una persona, la severidad que le asigna. Vacío si está todo. */
export function handledProblems(round: Reviewed, given: readonly Handled[] | undefined): string[] {
	const list = given ?? [], sent = round.findings.filter(opensRound).map((finding) => finding.id), problems: string[] = [];
	const commented = new Set(round.findings.filter((finding) => finding.comment).map((finding) => finding.id));
	for (const id of sent) if (!list.some((handled) => handled.id === id)) problems.push(`falta ${id}`);
	list.forEach((handled, index) => {
		if (!sent.includes(handled.id)) problems.push(`${handled.id} no es un hallazgo de esta ronda`);
		else if (list.findIndex((other) => other.id === handled.id) !== index) problems.push(`${handled.id} está repetido`);
		else if (!handled.fixed && !handled.note?.trim()) problems.push(`${handled.id}: si no lo corregiste, decí por qué en note`);
		else if (commented.has(handled.id) && !handled.severity) problems.push(`${handled.id} es el comentario de una persona: asignale severity`);
	});
	return problems;
}

/** Cada hallazgo que abrió la ronda tiene que estar, una sola vez (ver `handledProblems`). Tira con todo lo que falta. */
export function checkHandled(round: Reviewed, given: readonly Handled[] | undefined): Handled[] {
	const problems = handledProblems(round, given);
	if (problems.length) throw new Error(`omi_flow_done tiene que decir qué hiciste con cada hallazgo de la ronda (handled: id, fixed y note; severity en los comentarios de personas): ${problems.join("; ")}.`);
	return [...given ?? []];
}

/** Anota en la ronda lo que se hizo con cada hallazgo. Un comentario toma la severidad que le asignó quien corrige. */
export function applyHandled(round: Reviewed, list: readonly Handled[]): void {
	for (const handled of list) {
		const finding = round.findings.find((item) => item.id === handled.id);
		if (!finding) continue;
		finding.outcome = { fixed: handled.fixed, note: redact(handled.note?.trim() ?? "").slice(0, 2000) };
		if (finding.comment && handled.severity) finding.severity = handled.severity;
	}
}
