// Lo que OMI decidió sola por una regla de Foundations (#115): Dudas = decidir solo, Al rendirse = seguir, o un
// reintento de Intentos. Queda en el estado; antes del PR va en su cuerpo (y al publicarse queda anotada) y después, en un comentario del PR.
// Puro: registrar no ejecuta nada ni concede permisos; cada efecto conserva su autorización.
import { Type, type Static } from "typebox";
import type { WorkflowV2 } from "./model.ts";
import { clipText, shorten } from "./words.ts";

export const AUTONOMY_BRAKES = ["needs-info", "inference", "agreement", "pause", "human-required", "correction-scope", "security-blocker", "rounds-exhausted", "budget-exhausted", "operation-failed", "review-failed", "uncertain"] as const;
export type AutonomyBrake = (typeof AUTONOMY_BRAKES)[number];
export type AutonomyRule = "dudas" | "rendirse" | "intentos" | "incierta";
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: "\\S" });
export const MAX_AUTONOMY = 100;
export const AutonomyEntrySchema = Type.Object({
	id: text(100), brake: Type.Enum(AUTONOMY_BRAKES), rule: Type.Enum(["dudas", "rendirse", "intentos", "incierta"]),
	/** Qué eligió, en una línea: la opción recomendada o el camino de «seguir». */
	choice: text(400),
	/** Por qué hacía falta decidir: la duda, el hallazgo o lo que se agotó. */
	detail: text(2000), phase: text(32), at: text(100),
	/** Ya está en el PR: en el cuerpo con el que se publicó o, después, en su comentario. */
	noted: Type.Optional(Type.Literal(true)),
}, { additionalProperties: false });
export type AutonomyEntry = Static<typeof AutonomyEntrySchema>;
export interface AutonomyInput { brake: AutonomyBrake; rule: AutonomyRule; choice: string; detail: string }

export const BRAKE_LABELS: Record<AutonomyBrake, string> = {
	"needs-info": "Pedido ambiguo", inference: "Inferencia sin confirmar", agreement: "Cambio de alcance sin cita", pause: "El agente quería pausar",
	"human-required": "Hallazgo que pedía una persona", "correction-scope": "Corrección que el evaluador no dio por segura",
	"security-blocker": "Blocker de seguridad", "rounds-exhausted": "Intentos agotados", "budget-exhausted": "Presupuesto agotado", "operation-failed": "Operación fallida",
	"review-failed": "La Review no corrió", uncertain: "Acción incierta que no se pudo leer",
};
export const AUTONOMY_RULES: Record<AutonomyRule, string> = { dudas: "Dudas: decidir solo", rendirse: "Al rendirse: seguir", intentos: "Intentos: repetir", incierta: "Acción incierta: asumir que falló y repetir" };
/** El motivo que firma lo que OMI acepta al rendirse (riesgos y rojos): el PR lo separa de lo que aceptó una persona. */
export const OMI_GIVE_UP_REASON = "Al rendirse = seguir (Foundations): OMI lo aceptó al agotar las vueltas; queda anotado en el PR";
export const acceptedByOmi = (a: { reason: string }): boolean => a.reason === OMI_GIVE_UP_REASON;
// Los topes del esquema. Antes se cortaba con slice y el comentario terminaba a mitad de un ID; ahora en un espacio y con «…».
const MAX_DETAIL = 2000, MAX_CHOICE = 400;
const clip = (value: string, max: number) => clipText(value, max) || "sin detalle";

// Un detalle con ítems: la primera línea dice qué pasó y cada ítem va en su línea con «- ». No cambia el esquema: son
// saltos de línea dentro de detail, que el comentario del PR y la TUI muestran como lista. Ej.:
// «se agotaron las rondas de corrección.\nQuedan 10 hallazgos anotados en el PR:\n- land-check · alta · En la confirmación…\n- y 2 más».
const MAX_ITEMS = 8, ITEM = 200, HEAD = 400;
/** Entra en el tope de detail por construcción: cada ítem en una línea cortada en un espacio y, si no entran todos, el
 * último dice cuántos faltan. Sin ítems, sólo lo que pasó. */
export function itemizedDetail(head: string, label: string, items: readonly string[], max = MAX_DETAIL): string {
	const lines = items.map((item) => `- ${shorten(item, ITEM)}`), more = (n: number) => `- y ${n} más`;
	let detail = shorten(head, HEAD) + (lines.length ? `\n${shorten(label, HEAD)}` : ""), shown = 0;
	for (const line of lines) {
		const reserve = shown + 1 < lines.length ? more(lines.length).length + 1 : 0;
		if (shown === MAX_ITEMS || detail.length + line.length + 1 + reserve > max) break;
		detail += `\n${line}`; shown++;
	}
	return shown < lines.length ? `${detail}\n${more(lines.length - shown)}` : detail;
}
const SEVERITY: Record<string, string> = { critical: "crítica", high: "alta", medium: "media", low: "baja", unknown: "sin severidad" };
/** Un hallazgo del ledger como ítem: su nombre corto (sin «review:<uuid>:»), la severidad en palabras y el texto.
 * De GitHub el id es el número del comentario. Ej.: «land-check · alta · En la confirmación…», «comentario 501 · sin severidad · …». */
export function findingItem(f: { id: string; observations: readonly { provider: string; externalId: string; severity: string; text: string }[] }): string {
	const o = f.observations.at(-1);
	const name = !o ? f.id.replace(/^review:[^:]*:/, "") : o.provider === "github" ? `comentario ${o.externalId}` : o.externalId;
	return `${name} · ${SEVERITY[o?.severity ?? "unknown"] ?? o?.severity} · ${o?.text ?? ""}`;
}

/** Agrega la decisión al estado. La misma decisión repetida en la misma etapa no se duplica. */
export function recordAutonomy(state: WorkflowV2, input: AutonomyInput, at: string): WorkflowV2 {
	const entries = state.autonomy ?? [], choice = clip(input.choice, MAX_CHOICE), detail = clip(input.detail, MAX_DETAIL);
	if (entries.some((e) => e.brake === input.brake && e.choice === choice && e.detail === detail && e.phase === state.phase)) return state;
	const entry: AutonomyEntry = { id: `autonomy:${(entries.at(-1) ? Number(entries.at(-1)!.id.split(":")[1]) : 0) + 1}`, brake: input.brake, rule: input.rule, choice, detail, phase: state.phase, at };
	return { ...state, autonomy: [...entries, entry].slice(-MAX_AUTONOMY) };
}
export function markAutonomyNoted(state: WorkflowV2, id: string): WorkflowV2 {
	return { ...state, autonomy: (state.autonomy ?? []).map((e) => e.id === id ? { ...e, noted: true as const } : e) };
}
/** Todas anotadas: el cuerpo del PR que se acaba de publicar ya las muestra. */
export const notedAutonomy = (entries: readonly AutonomyEntry[]): AutonomyEntry[] => entries.map((e) => ({ ...e, noted: true as const }));
/** El detalle en partes. Antes de los ítems, lo que pasó; si hay más de una línea, la última es el título de la lista.
 * Una línea suelta después de un ítem sigue a ese ítem. Un detalle sin ítems (un error, un motivo) es todo «lo que pasó».
 * Ej.: «se agotaron las rondas.\nQuedan 2 anotados:\n- a\n- b» → { head: "se agotaron las rondas.", title: "Quedan 2 anotados:", items: ["a", "b"] }. */
export function autonomyParts(e: Pick<AutonomyEntry, "detail">): { head: string; title: string; items: string[] } {
	const lines = e.detail.split("\n"), first = lines.findIndex((l) => l.startsWith("- "));
	if (first < 0) return { head: e.detail, title: "", items: [] };
	const before = lines.slice(0, first), titled = before.length > 1, items: string[] = [];
	for (const line of lines.slice(first)) {
		if (line.startsWith("- ")) items.push(line.slice(2));
		else if (line.trim()) items.push(`${items.pop()}\n${line}`);
	}
	return { head: (titled ? before.slice(0, -1) : before).join("\n"), title: titled ? before.at(-1)! : "", items };
}
const heading = (e: AutonomyEntry) => `${BRAKE_LABELS[e.brake]} (${AUTONOMY_RULES[e.rule]})`;
/** Una línea en texto plano, sin los ítems; quien la publica la escapa como Markdown. */
export function autonomyLine(e: AutonomyEntry): string {
	const { head, title } = autonomyParts(e);
	return `${heading(e)}: ${e.choice}. ${head}${title ? ` ${title}` : ""}`;
}
/** Aviso para la persona en la TUI: qué frenó y la regla, qué pasó, el próximo paso y los ítems, cada uno en su línea. */
export function autonomyNotice(e: AutonomyEntry): string {
	const { head, title, items } = autonomyParts(e);
	return [`OMI decidió sola · ${heading(e)}`, `Qué pasó: ${head}`, `Próximo paso: ${e.choice}`, ...(title ? [title] : []), ...items.map((i) => `- ${i}`)].join("\n");
}
