// Lo que OMI decidió sola por una regla de Foundations (#115): Dudas = decidir solo, Al rendirse = seguir, o un
// reintento de Intentos. Queda en el estado; antes del PR va en su cuerpo (y al publicarse queda anotada) y después, en un comentario del PR.
// Puro: registrar no ejecuta nada ni concede permisos; cada efecto conserva su autorización.
import { Type, type Static } from "typebox";
import type { WorkflowV2 } from "./model.ts";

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
const RULES: Record<AutonomyRule, string> = { dudas: "Dudas: decidir solo", rendirse: "Al rendirse: seguir", intentos: "Intentos: repetir", incierta: "Acción incierta: asumir que falló y repetir" };
/** El motivo que firma lo que OMI acepta al rendirse (riesgos y rojos): el PR lo separa de lo que aceptó una persona. */
export const OMI_GIVE_UP_REASON = "Al rendirse = seguir (Foundations): OMI lo aceptó al agotar las vueltas; queda anotado en el PR";
export const acceptedByOmi = (a: { reason: string }): boolean => a.reason === OMI_GIVE_UP_REASON;
const clip = (value: string, max: number) => value.trim().slice(0, max) || "sin detalle";

/** Agrega la decisión al estado. La misma decisión repetida en la misma etapa no se duplica. */
export function recordAutonomy(state: WorkflowV2, input: AutonomyInput, at: string): WorkflowV2 {
	const entries = state.autonomy ?? [], choice = clip(input.choice, 400), detail = clip(input.detail, 2000);
	if (entries.some((e) => e.brake === input.brake && e.choice === choice && e.detail === detail && e.phase === state.phase)) return state;
	const entry: AutonomyEntry = { id: `autonomy:${(entries.at(-1) ? Number(entries.at(-1)!.id.split(":")[1]) : 0) + 1}`, brake: input.brake, rule: input.rule, choice, detail, phase: state.phase, at };
	return { ...state, autonomy: [...entries, entry].slice(-MAX_AUTONOMY) };
}
export function markAutonomyNoted(state: WorkflowV2, id: string): WorkflowV2 {
	return { ...state, autonomy: (state.autonomy ?? []).map((e) => e.id === id ? { ...e, noted: true as const } : e) };
}
/** Todas anotadas: el cuerpo del PR que se acaba de publicar ya las muestra. */
export const notedAutonomy = (entries: readonly AutonomyEntry[]): AutonomyEntry[] => entries.map((e) => ({ ...e, noted: true as const }));
/** Una línea en texto plano; quien la publica la escapa como Markdown. */
export const autonomyLine = (e: AutonomyEntry): string => `${BRAKE_LABELS[e.brake]} (${RULES[e.rule]}): ${e.choice}. ${e.detail}`;
/** Aviso para la persona en la TUI. */
export const autonomyNotice = (e: AutonomyEntry): string => `OMI decidió sola · ${autonomyLine(e)}`;
