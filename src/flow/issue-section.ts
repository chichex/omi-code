// La sección de OMI en el cuerpo del issue (#133, Fase 4): va al final, entre marcadores, y lleva las inferencias con lo que se contestó o decidió y el
// triage. Se reescribe entera cada vez. El pedido de arriba no se toca: queda byte a byte, también con lo que la persona escribió después. Un marcador
// dentro de un bloque de código del pedido no es el de OMI. Todo dato que se publica pasa por el tapado de secretos y por markdown.ts. Lógica pura.
import { publishable } from "./review-comment.ts";
import type { FlowState, Inference } from "./state.ts";

export const SECTION_BEGIN = "<!-- omi-flow:section -->";
export const SECTION_END = "<!-- /omi-flow:section -->";
/** Lo que separa el pedido de la sección cuando OMI la agrega. */
const GAP = "\n\n";
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface Scan { at?: { begin: number; end: number }; open?: string }
/** Dónde están los marcadores de la sección (`begin` y `end` son posiciones del cuerpo; `end` es el final de la línea del cierre), sin contar los que están
 * dentro de un bloque de código cercado, y la cerca que queda abierta al final del cuerpo, si queda alguna. */
function scan(body: string): Scan {
	let open: { char: string; size: number } | undefined, begin = -1, offset = 0, at: Scan["at"];
	for (const raw of body.split("\n")) {
		const start = offset, line = raw.replace(/\r$/, ""), mark = FENCE.exec(line);
		offset += raw.length + 1;
		if (open) {
			if (mark && mark[1]![0] === open.char && mark[1]!.length >= open.size && !mark[2]!.trim()) open = undefined;
			continue;
		}
		if (mark && !(mark[1]![0] === "`" && mark[2]!.includes("`"))) { open = { char: mark[1]![0]!, size: mark[1]!.length }; continue; }
		if (!at && line === SECTION_BEGIN && begin < 0) begin = start;
		else if (!at && line === SECTION_END && begin >= 0) at = { begin, end: start + line.length };
	}
	return { ...(at ? { at } : {}), ...(open ? { open: open.char.repeat(open.size) } : {}) };
}

/** El cuerpo del issue partido en el pedido (todo lo que no es la sección, sin el hueco que OMI dejó arriba) y la sección, si hay. Un cuerpo sin sección es todo pedido. */
export function splitIssueBody(body: string): { request: string; section: string | undefined } {
	const { at } = scan(body);
	if (!at) return { request: body, section: undefined };
	const before = body.slice(0, at.begin), after = body.slice(at.end);
	return { request: (before.endsWith(GAP) ? before.slice(0, -GAP.length) : before) + (after === "\n" ? "" : after), section: body.slice(at.begin, at.end) };
}
/** Un pedido es el mismo aunque cambie el espacio del final: es lo que OMI agrega o saca al escribir la sección. */
export const sameRequest = (a: string, b: string): boolean => a.trimEnd() === b.trimEnd();

/** El cuerpo con `block` como su sección: reemplaza la que hay o la agrega al final. Lo de afuera queda como estaba. */
export function withSection(body: string, block: string): string {
	const { at, open } = scan(body);
	if (at) return body.slice(0, at.begin) + block + body.slice(at.end);
	// Un pedido que termina dentro de un bloque de código sin cerrar se come la sección: se cierra antes de agregarla.
	const head = body ? `${body}${body.endsWith("\n") ? "\n" : GAP}${open ? `${open}\n\n` : ""}` : "";
	return `${head}${block}\n`;
}

const WHO = { person: "la persona contestó", omi: "OMI decidió" } as const;
/** Ej.: «- **Qué** (75 %): ¿El botón va en el header? → la persona contestó: En el header». */
function inferenceLine(inference: Inference): string {
	const { resolution } = inference;
	return `- **${inference.kind === "what" ? "Qué" : "Cómo"}** (${inference.confidence} %): ${publishable(inference.text, 400)} → ${resolution ? `${WHO[resolution.by]}: ${publishable(resolution.choice, 400)}` : "sin resolver"}`;
}

/** La sección de OMI, entera, con sus marcadores: las inferencias con su respuesta y el triage, si ya corrió. */
export function sectionBlock(state: Pick<FlowState, "intake" | "triage">): string {
	const inferences = state.intake?.inferences ?? [], { triage } = state;
	return [
		SECTION_BEGIN, "## OMI Flow", "",
		"_OMI escribe esta sección y la reescribe entera en cada step. El pedido, arriba, no se toca: si lo editás, OMI lo toma como un comentario tuyo._", "",
		"### Inferencias", ...(inferences.length ? inferences.map(inferenceLine) : ["El pedido estaba claro: OMI no tuvo nada que suponer."]),
		...(triage ? ["", "### Triage", `**${triage.plan ? "Con plan" : "Sin plan"}** · ${publishable(triage.reason, 600)}`] : []),
		SECTION_END,
	].join("\n");
}
