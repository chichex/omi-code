// Preguntas de /omi-foundations sobre el componente de preguntas de la TUI: el valor vigente va primero, marcado
// «(actual)», y Enter lo mantiene. Esc en cualquier pantalla corta el flujo sin escribir nada (FlowCancelled).
// Sin Pi ni I/O: reciben `ask`, que muestra una tanda y devuelve las respuestas.
import type { AskResult, Question, QuestionAnswer, QuestionBatch } from "./questions/batch.ts";

export type Ask = (batch: QuestionBatch) => Promise<AskResult>;
/** Esc o cerrar una tanda: el flujo sale sin escribir. */
export class FlowCancelled extends Error {
	constructor() { super("Configuración cancelada: no se guardó nada."); this.name = "FlowCancelled"; }
}
export const CURRENT_TAG = "(actual)";
/** Las filas que eligen las teclas 1–9: una pregunta con más opciones se pagina. */
export const MAX_ROWS = 9;

export interface Choice<T> { readonly label: string; readonly description: string; readonly value: T }
/** Una pregunta de una sola respuesta. `current`: el valor vigente, que va primero; si no está entre `choices`,
 * se agrega con su propia etiqueta. Sin `current`, la primera no lleva marca. */
export interface OneOf<T> {
	readonly id: string; readonly header: string; readonly question: string; readonly detail?: string;
	readonly choices: readonly Choice<T>[];
	readonly current?: { readonly value: T; readonly label: string; readonly description: string } | undefined;
	/** Igualdad de valores; por defecto Object.is. Método: compara sin depender de la varianza de T. */
	same?(a: T, b: T): boolean;
	/** La marca de la vigente; por defecto «(actual)». Vacía: va primero y Enter la elige, sin marca. */
	readonly tag?: string;
	/** Respuesta escrita, por ejemplo un path o un workflow; `parse` la convierte en el valor. */
	readonly free?: { readonly validate: (text: string) => string | undefined; readonly parse: (text: string) => T };
}

/** Las opciones en orden: la vigente primero y el resto como las dio el caller. */
export function ordered<T>(pick: OneOf<T>): Choice<T>[] {
	const current = pick.current;
	if (!current) return [...pick.choices];
	const same = (a: T, b: T) => pick.same ? pick.same(a, b) : Object.is(a, b);
	const found = pick.choices.find((choice) => same(choice.value, current.value));
	return [found ?? current, ...pick.choices.filter((choice) => choice !== found)];
}
function question<T>(pick: OneOf<T>, options: readonly Choice<T>[]): Question {
	return {
		id: pick.id, header: pick.header, question: pick.question, ...(pick.detail ? { detail: pick.detail } : {}),
		options: options.map(({ label, description }) => ({ label, description })), multiSelect: false,
		// Sin vigente, el cursor arranca en la primera, sin marca: un número elige y sigue, como en el resto del flujo.
		recommended: options.length > 0, tag: pick.current ? pick.tag ?? CURRENT_TAG : "",
		freeText: pick.free ? { multiline: false, validate: pick.free.validate } : false,
	};
}
function chosen<T>(pick: OneOf<T>, options: readonly Choice<T>[], answer: QuestionAnswer | undefined): T {
	const label = answer?.options[0];
	const found = label === undefined ? undefined : options.find((option) => option.label === label);
	if (found) return found.value;
	const text = answer?.text?.trim();
	if (text && pick.free && !pick.free.validate(text)) return pick.free.parse(text);
	throw new Error(`Respuesta inválida para «${pick.question}»; no se guardó nada.`);
}
async function shown(ask: Ask, batch: QuestionBatch): Promise<QuestionAnswer[]> {
	const answer = await ask(batch);
	if (answer.status === "cancelled") throw new FlowCancelled();
	return answer.answers;
}

type Values<T extends readonly OneOf<unknown>[]> = { -readonly [K in keyof T]: T[K] extends OneOf<infer V> ? V : never };
/** Hasta cuatro preguntas en pestañas, en una sola pantalla. */
export async function askAll<T extends readonly OneOf<unknown>[]>(ask: Ask, title: string, picks: T): Promise<Values<T>> {
	const options = picks.map((pick) => ordered(pick));
	const answers = await shown(ask, { title, questions: picks.map((pick, i) => question(pick, options[i]!)) });
	return picks.map((pick, i) => chosen(pick, options[i]!, answers.find((answer) => answer.id === pick.id))) as Values<T>;
}
export async function askOne<T>(ask: Ask, title: string, pick: OneOf<T>): Promise<T> {
	const [value] = await askAll(ask, title, [pick] as const);
	return value;
}

const MORE = Symbol("más");
/** Una pregunta con muchas opciones (modelos, workflows), de a páginas: la vigente queda fija arriba y la última fila
 * pasa a la página siguiente. Con pocas opciones es una pregunta común. */
export async function askPaged<T>(ask: Ask, title: string, pick: OneOf<T>): Promise<T> {
	const all = ordered(pick), pinned = pick.current ? all.slice(0, 1) : [], rest = all.slice(pinned.length);
	const room = MAX_ROWS - pinned.length - (pick.free ? 1 : 0);
	if (rest.length <= room) return askOne(ask, title, pick);
	const size = room - 1, pages = Math.ceil(rest.length / size);
	for (let page = 0; ; page = (page + 1) % pages) {
		const slice = rest.slice(page * size, (page + 1) * size), last = page === pages - 1;
		const more: Choice<T | typeof MORE> = { label: last ? "Volver a las primeras" : `Más opciones (${page + 2}/${pages})`, description: last ? "Vuelve a la primera página" : "Muestra la página siguiente", value: MORE };
		const value = await askOne<T | typeof MORE>(ask, title, { ...pick, choices: [...pinned, ...slice, more], current: pick.current, same: (a: T | typeof MORE, b: T | typeof MORE) => a === MORE || b === MORE ? a === b : pick.same ? pick.same(a, b) : Object.is(a, b) });
		if (value !== MORE) return value;
	}
}

/** La puerta de un bloque: «Land · hoy: …» → Mantener · Cambiar. `next`: el bloque que sigue. true: abrir sus preguntas. */
export async function askGate(ask: Ask, title: string, header: string, today: string, next: string): Promise<boolean> {
	const answers = await shown(ask, { title, questions: [{
		id: "puerta", header, question: `${header} · hoy: ${today}`, multiSelect: false, recommended: true, tag: "", freeText: false,
		options: [{ label: "Mantener", description: next ? `Sigue igual y pasa al bloque ${next}` : "Sigue igual y pasa al resumen" }, { label: "Cambiar", description: `Abre las preguntas de ${header}` }],
	}] });
	const label = answers[0]?.options[0];
	if (label !== "Mantener" && label !== "Cambiar") throw new Error("Respuesta inválida de la puerta; no se guardó nada.");
	return label === "Cambiar";
}

/** Marcar varias: devuelve las elegidas. `initial`: las que ya están marcadas al abrir. Enter sin marcar ninguna es «ninguna». */
export async function askMany(ask: Ask, title: string, spec: { id: string; header: string; question: string; detail?: string; options: readonly { label: string; description: string }[]; initial: readonly string[] }): Promise<string[]> {
	const answers = await shown(ask, { title, questions: [{
		id: spec.id, header: spec.header, question: spec.question, ...(spec.detail ? { detail: spec.detail } : {}), options: spec.options, multiSelect: true, recommended: false, freeText: false,
		initial: { options: spec.initial, text: null },
	}] });
	return answers[0]?.options ?? [];
}

/** «Foundations · chichex/omi-code · 5/7 Land»: dónde estás. Sin posición, el comienzo o el resumen. */
export function flowTitle(repo: string, where?: string): string {
	return `Foundations · ${repo}${where ? ` · ${where}` : ""}`;
}
