// La sección de OMI en el cuerpo del issue (#133, Fase 4): va al final, entre marcadores, y lleva las inferencias con lo que se contestó o decidió, el
// triage y, con `plan` (Fase 5), el plan vigente (o el link a su comentario si no entra en el cuerpo). Se reescribe entera cada vez. El pedido de arriba no se toca: queda byte a byte, también con lo que la persona escribió después. Un marcador
// dentro de un bloque de código del pedido no es el de OMI. Todo dato que se publica pasa por el tapado de secretos y por markdown.ts. Lógica pura.
import { planSection } from "./plan-text.ts";
import { fit, moreInState, publishable } from "./review-comment.ts";
import type { FlowState, Inference } from "./state.ts";
import { terminalSafe } from "./terminal.ts";

export const SECTION_BEGIN = "<!-- omi-flow:section -->";
export const SECTION_END = "<!-- /omi-flow:section -->";
/** Lo que separa el pedido de la sección cuando OMI la agrega. Siempre el mismo, aunque el pedido ya termine en un salto: así al separarlos se saca lo mismo que se puso. */
const GAP = "\n\n";
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** Un pedido que termina dentro de un bloque de código sin cerrar se come la sección: OMI cierra la cerca antes de ella, y el marcador de apertura lo dice
 * (`fence=```), así esa cerca es de OMI y no del pedido, que vuelve tal como estaba. */
const FENCED_BEGIN = /^<!-- omi-flow:section fence=(`{3,}|~{3,}) -->$/;

/** `begin`: dónde empieza la sección (la línea de la cerca de OMI, si la hay) y `end`: el final de la línea del cierre. */
interface Found { begin: number; end: number; fence?: string }
interface Scan { at?: Found; open?: string }
/** Dónde está la sección, sin contar los marcadores que están dentro de un bloque de código cercado, y la cerca que queda abierta al final del cuerpo, si queda alguna. Con
 * más de un marcador de apertura antes del cierre (uno suelto, que alguien escribió fuera de un bloque de código), vale el último: la sección es lo que va entre ese y el cierre. */
function scan(body: string): Scan {
	let open: { char: string; size: number } | undefined, begin = -1, fence: string | undefined, offset = 0, at: Found | undefined, closed: { start: number; line: string } | undefined;
	for (const raw of body.split("\n")) {
		const start = offset, line = raw.replace(/\r$/, ""), mark = FENCE.exec(line), justClosed = closed;
		closed = undefined;
		offset += raw.length + 1;
		if (open) {
			if (mark && mark[1]![0] === open.char && mark[1]!.length >= open.size && !mark[2]!.trim()) { open = undefined; closed = { start, line }; }
			continue;
		}
		if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) { open = { char: mark[1]![0]!, size: mark[1]!.length }; continue; }
		if (at) continue;
		const fenced = FENCED_BEGIN.exec(line);
		if (line === SECTION_BEGIN) { begin = start; fence = undefined; }
		else if (fenced && justClosed && justClosed.line === fenced[1]) { begin = justClosed.start; fence = fenced[1]; }
		else if (begin >= 0 && line === SECTION_END) at = { begin, end: start + line.length, ...(fence ? { fence } : {}) };
	}
	return { ...(at ? { at } : {}), ...(open ? { open: open.char.repeat(open.size) } : {}) };
}

/** El cuerpo del issue partido en el pedido (todo lo que no es la sección, sin el hueco que OMI dejó arriba) y la sección, si hay. Un cuerpo sin sección es todo pedido. */
export function splitIssueBody(body: string): { request: string; section: string | undefined } {
	const { at } = scan(body);
	if (!at) return { request: body, section: undefined };
	const before = body.slice(0, at.begin), after = body.slice(at.end);
	// OMI cierra la sección con un salto: lo que sólo es eso no es del pedido. Lo que la persona escribió después, sí.
	return { request: before.replace(/\r?\n\r?\n$/, "") + (/^\s*$/.test(after) ? "" : after), section: body.slice(at.begin, at.end) };
}
/** Un pedido es el mismo aunque cambie el espacio del final (lo que OMI agrega o saca al escribir la sección) o los controles que se sacan al leerlo (un \r de un CRLF). */
export const sameRequest = (a: string, b: string): boolean => terminalSafe(a).trimEnd() === terminalSafe(b).trimEnd();

/** El cuerpo con `block` como su sección: reemplaza la que hay o la agrega al final. Lo de afuera queda como estaba. */
export function withSection(body: string, block: string): string {
	const { at, open } = scan(body), fence = at ? at.fence : open;
	const piece = fence ? `${fence}\n${block.replace(SECTION_BEGIN, `<!-- omi-flow:section fence=${fence} -->`)}` : block;
	if (at) return body.slice(0, at.begin) + piece + body.slice(at.end);
	return `${body ? body + GAP : ""}${piece}\n`;
}

const WHO = { person: "la persona contestó", omi: "OMI decidió" } as const;
/** Cuánto de la cita con la que el pedido resolvió una inferencia se muestra en la sección; el estado la guarda entera. Así varias citas largas no dejan afuera inferencias enteras. */
const QUOTE_SHOWN = 300;
/** Ej.: «- **Qué** (75 %): ¿El botón va en el header? → la persona contestó: En el header (Arriba, junto al logo)». Si lo resolvió el pedido, con la frase que lo dice (si la tiene):
 * «- **Cómo** (55 %): ¿Las filas nuevas heredan las claves viejas? → Lo dice el pedido: Claves viejas plan/verify — "Las filas nuevas heredan el valor de las viejas"». */
function inferenceLine(inference: Inference): string {
	const { resolution } = inference;
	const chosen = !resolution ? "sin resolver"
		: resolution.by === "request" ? `Lo dice el pedido: ${publishable(resolution.choice, 400)}${resolution.quote ? ` — "${publishable(resolution.quote, QUOTE_SHOWN)}"` : ""}`
		: `${WHO[resolution.by]}: ${publishable(resolution.choice, 400)}${resolution.description ? ` (${publishable(resolution.description, 200)})` : ""}`;
	return `- **${inference.kind === "what" ? "Qué" : "Cómo"}** (${inference.confidence} %): ${publishable(inference.text, 400)} → ${chosen}`;
}

/** Cuánto ocupan, como mucho, las inferencias de la sección: con el triage y el título, la sección entera queda en unos 12 000 caracteres y el pedido de un issue nuevo
 * (`ISSUE_REQUEST_MAX`, un límite propio de OMI) deja lugar de sobra bajo los 65 536 caracteres que documenta GitHub. Lo que no entra lo dice la última línea. */
const INFERENCES_BUDGET = 9_000;
/** La sección de OMI, entera, con sus marcadores: las inferencias con su respuesta, el triage, si ya corrió, y el plan vigente, si `plan` ya lo escribió. */
export function sectionBlock(state: Pick<FlowState, "intake" | "triage" | "plan">): string {
	const inferences = state.intake?.inferences ?? [], { triage } = state, version = state.plan?.versions.at(-1);
	return [
		SECTION_BEGIN, "## OMI Flow", "",
		"_OMI escribe esta sección y la reescribe entera en cada step. El pedido, arriba, no se toca: si lo editás, OMI lo toma como un comentario tuyo._", "",
		"### Inferencias", ...(inferences.length ? fit(inferences.map(inferenceLine), INFERENCES_BUDGET, moreInState) : ["El pedido estaba claro: OMI no tuvo nada que suponer."]),
		...(triage ? ["", "### Triage", `**${triage.plan ? "Con plan" : "Sin plan"}** · ${publishable(triage.reason, 600)}`] : []),
		...(version ? ["", ...planSection(version)] : []),
		SECTION_END,
	].join("\n");
}
