// Lo que OMI Flow publica en GitHub por cada ronda de `pr` (#143): el comentario de la ronda y la respuesta a cada comentario de una
// persona. Todo texto de un lente, del Implementador o de una persona pasa primero por redact (secretos) y después por
// markdown.ts: en GitHub nada queda activo. Cada comentario lleva su marcador en la primera línea: OMI lo busca antes de publicar
// (un corte no duplica) y nunca cuenta uno suyo como hallazgo.
import { opensRound, redact, where } from "./findings.ts";
import { code, prose } from "./markdown.ts";
import type { Finding, Round } from "./state.ts";
import { clipText } from "./words.ts";

export const ROUND_MARKER = (number: number) => `<!-- omi-flow:round:${number} -->`;
export const REPLY_MARKER = (key: string) => `<!-- omi-flow:reply:${key} -->`;
const firstLine = (body: string) => body.split("\n", 1)[0] ?? "";
/** Un comentario de OMI: su marcador está en la primera línea. */
export const isOmiBody = (body: string) => firstLine(body).trimStart().startsWith("<!-- omi-flow:");
export const hasMarker = (body: string, marker: string) => firstLine(body).trim() === marker;

/** Texto ajeno listo para publicar: secretos tapados, recortado y sin nada activo. */
export const publishable = (value: string, max = 1500): string => prose(clipText(redact(value), max));

const MAX_LISTED = 60;
/** GitHub rechaza un comentario o un cuerpo de más de 65 536 caracteres: lo que OMI publica queda debajo de esto. */
export const GITHUB_TEXT_LIMIT = 60_000;
/** Un hallazgo como ítem de lista. Ej.: «- **medium** · `security` · `src/a.ts:12` — falta validar el input». */
export function findingLine(finding: Finding): string {
	const from = finding.comment ? `comentario de ${code(`@${finding.comment.author}`)}` : code(finding.source), place = where(finding);
	return `- **${finding.severity}** · ${from}${place ? ` · ${code(place)}` : ""} — ${publishable(finding.text)}`;
}
/** Hasta `max` líneas que entran en `budget` caracteres, contando el salto de cada una. Si no entran todas, la última dice
 * cuántas quedaron afuera: `more(n)`, que siempre entra. Ej.: 200 hallazgos largos → los que entran y «- … y 170 más». */
export function fit(lines: readonly string[], budget: number, more: (left: number) => string, max = Number.POSITIVE_INFINITY): string[] {
	const kept: string[] = [];
	let used = 0;
	for (const [index, line] of lines.entries()) {
		const room = index === lines.length - 1 ? 0 : more(lines.length - index - 1).length + 1;
		if (kept.length >= max || used + line.length + 1 + room > budget) return [...kept, more(lines.length - index)];
		kept.push(line); used += line.length + 1;
	}
	return kept;
}
const listed = (findings: readonly Finding[], budget: number): string[] => fit(findings.map(findingLine), budget, (left) => `- … y ${left} más`, MAX_LISTED);

/** El comentario de una ronda: los hallazgos de todos los lentes y de las personas, lo que quedó anotado y los lentes sin resultado.
 * Con la última revisión no se corrige nada: lo que se mergea es lo que se revisó. */
export function roundComment(round: Round, max: number): string {
	// Cada lista tiene su parte de GITHUB_TEXT_LIMIT: 36 000 + 14 000 + 8 000, más los títulos.
	const opening = round.findings.filter(opensRound), noted = round.findings.filter((finding) => !opensRound(finding)), last = round.number >= max;
	const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
	return [
		ROUND_MARKER(round.number),
		`### Revisión de OMI Flow · ronda ${round.number} de ${max}`,
		`Commit revisado: ${code(round.commit.slice(0, 7))}.`, "",
		...(opening.length
			? [last ? `**${plural(opening.length, "hallazgo queda", "hallazgos quedan")} sin corregir**: es la última revisión y sólo anota, así lo que se mergea es lo que se revisó.`
				: `**${plural(opening.length, "hallazgo abre", "hallazgos abren")} ronda**: el Implementador ${opening.length === 1 ? "lo corrige" : "los corrige"}.`, ...listed(opening, 36_000), ""]
			: ["No hay hallazgos que abran ronda.", ""]),
		...(noted.length ? ["**Anotados** (no abren ronda):", ...listed(noted, 14_000), ""] : []),
		...(round.missing.length ? ["**Lentes sin resultado** (no frenan la revisión):", ...fit(round.missing.map((miss) => `- ${code(miss.lens)}: ${publishable(miss.reason, 300)}`), 8_000, (left) => `- … y ${left} más`), ""] : []),
		"<sub>Revisión de OMI Flow, con los lentes de `pr`.</sub>",
	].join("\n");
}

/** La respuesta a un comentario de una persona, con lo que se hizo. Ej.: «Corregido en `abc1234`.» o «No lo cambio porque …». */
export function replyBody(finding: Finding, fixed: string | undefined): string {
	const comment = finding.comment;
	if (!comment) throw new Error("Sólo se responde a un comentario de una persona");
	const note = finding.outcome?.note.trim().replace(/[.\s]+$/, "") ?? "";
	const said = finding.outcome?.fixed && fixed
		? `Corregido en ${code(fixed.slice(0, 7))}.${note ? ` ${publishable(note)}.` : ""}`
		: note ? `No lo cambio porque ${publishable(note)}.` : "No lo cambio.";
	// El hilo de una línea del diff ya muestra a quién se responde; un comentario general, no.
	const quote = comment.kind === "line" ? [] : [`En respuesta a ${code(`@${comment.author}`)}: «${publishable(finding.text, 160)}»`, ""];
	return [REPLY_MARKER(comment.key), ...quote, said].join("\n");
}
