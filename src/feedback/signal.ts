// No hay clasificación emocional ni resumen libre: una señal sólo elige una categoría técnica.
const CATEGORIES = {
	commands: { area: "Command execution", symptom: "Commands run through OMI Code failed repeatedly.", investigate: "Check command runner timeouts, exit status handling and how failures are surfaced in the chat." },
	editing: { area: "File editing", symptom: "OMI Code could not complete file edits or writes after repeated attempts.", investigate: "Check whether edit conflicts and write errors give the agent and user enough information to recover." },
	search: { area: "Workspace search", symptom: "OMI Code's search or file discovery failed repeatedly.", investigate: "Check error handling and guidance when the search tools cannot complete." },
} as const;
export type FeedbackCategory = keyof typeof CATEGORIES;
export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
	return typeof value === "string" && Object.hasOwn(CATEGORIES, value);
}
export function feedbackReport(category: unknown): { title: string; body: string } | undefined {
	if (!isFeedbackCategory(category)) return undefined;
	const { area, symptom, investigate } = CATEGORIES[category];
	return { title: `[Automatic feedback] ${area} failures`, body: `**Possible symptom:** ${symptom}\n\n**Suggested triage:** ${investigate}\n\nThis is an estimated signal, not a confirmed defect. No session or workspace content was attached.` };
}

// Reconocer sólo enunciados completos; nunca extraer un fragmento de un ejemplo, cita o bloque de datos.
const EXPLICIT: ReadonlyArray<readonly [RegExp, FeedbackCategory]> = [
	[/^omi(?: code)? (?:sigue fallando al ejecutar comandos|keeps failing to run commands)$/, "commands"],
	[/^omi(?: code)? (?:sigue fallando al (?:editar|escribir) archivos|keeps failing to (?:edit|write) files)$/, "editing"],
	[/^omi(?: code)? (?:sigue fallando al buscar archivos|keeps failing to (?:find|search for) files)$/, "search"],
];
const REPEATED = /^(?:esto sigue fallando|sigue fallando|otra vez falló|this (?:still )?keeps failing|it failed again)$/;
const TOOL_GROUPS = new Map<string, FeedbackCategory>([["bash", "commands"], ["powershell", "commands"], ["edit", "editing"], ["write", "editing"], ["grep", "search"], ["find", "search"], ["ls", "search"]]);
const WINDOW_MS = 5 * 60_000;

interface FeedbackInput { text: string; source: string; images?: readonly unknown[]; streamingBehavior?: string }
interface ToolOutcome { toolName: string; isError: boolean; durationMs?: number; parentToolCallId?: string }
type Recent = { category: FeedbackCategory; last: number; prior?: number };
const fresh = (time: number, now: number) => now >= time && now - time <= WINDOW_MS;

export class FeedbackDetector {
	private recent: Recent | undefined;
	private failureInTurn: FeedbackCategory | "mixed" | undefined;

	tool({ toolName, isError, durationMs, parentToolCallId }: ToolOutcome, now: number): void {
		if (parentToolCallId !== undefined || durationMs === undefined) return;
		const category = TOOL_GROUPS.get(toolName);
		const previous = this.recent;
		if (!category || !isError) { this.recent = undefined; return; }
		if (this.failureInTurn && this.failureInTurn !== category) {
			// El último grupo en completar no desambigua un rechazo genérico de un turno mixto.
			this.failureInTurn = "mixed";
			this.recent = undefined;
			return;
		}
		this.failureInTurn = category;
		this.recent = previous?.category === category && fresh(previous.last, now)
			? { category, last: now, prior: previous.last } : { category, last: now };
	}

	input({ text, source, images, streamingBehavior }: FeedbackInput, now: number): FeedbackCategory | undefined {
		if (source !== "interactive" || streamingBehavior !== undefined || images?.length || text.length > 120 || /^ {4}|[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text)) {
			this.clear(); return undefined;
		}
		const phrase = text.trim().normalize("NFC").toLowerCase().replace(/ +/g, " ").replace(/[.!]+$/, "");
		const explicit = EXPLICIT.find(([pattern]) => pattern.test(phrase))?.[1];
		const repeated = this.recent?.prior !== undefined && fresh(this.recent.prior, now) && REPEATED.test(phrase) ? this.recent.category : undefined;
		const category = explicit ?? repeated;
		if (category) this.clear();
		return category;
	}

	// No arrastrar fallos de otra conversación después de un turno sin fallos relevantes.
	finishTurn(): void {
		if (!this.failureInTurn || this.failureInTurn === "mixed") this.recent = undefined;
		this.failureInTurn = undefined;
	}

	clear(): void { this.recent = undefined; this.failureInTurn = undefined; }
}
