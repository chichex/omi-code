// Qué comentarios cuentan como hallazgos en una ronda de `pr` (#143): los del PR (generales, en líneas del diff y el cuerpo de las
// reviews) de personas con permiso de escritura (admin, maintain o write) que todavía no entraron en una ronda. La primera ronda
// lee también los del issue que llegaron después de arrancar el flujo: los de antes son la discusión del pedido. Los de OMI llevan
// su marcador en la primera línea y nunca cuentan, y tampoco los que no piden nada, como «LGTM» o «👍». Los demás se clasifican antes
// de entrar en la ronda (#151): uno que sólo informa («Corregido en abc1234») no es un hallazgo, y el que clasifica es un modelo.
import { canWrite, issueComments, lineComments, reviewBodies, type RemoteComment } from "./github-comments.ts";
import type { GitHub } from "./github.ts";
import { redact } from "./findings.ts";
import { isOmiBody } from "./review-comment.ts";
import type { CommentClass, Finding, FlowState } from "./state.ts";

export type { CommentClass };

/** Un comentario de una persona, listo para ser un hallazgo. `parent`: si responde en un hilo de una línea del diff, el comentario al
 * que responde (aunque sea de una app), con los secretos tapados y entero: el verificador lo lee, hasta `PARENT_MAX` caracteres y con la
 * marca de lo que le falta, para entender qué dice; no se guarda. `cut`: cuántos caracteres de su texto GitHub no trajo (pasaba el tope de
 * `github-comments.ts`); `parentCut`: GitHub trajo cortado el comentario al que responde. Con cualquiera de los dos el verificador no lo ve
 * entero y entra sin clasificar. */
export interface Person { key: string; kind: NonNullable<Finding["comment"]>["kind"]; id: number; author: string; text: string; path?: string; line?: number; thread?: number; parent?: string; cut?: number; parentCut?: true }
/** Cuánto del comentario al que responde otro se le muestra al verificador, en caracteres; si era más largo, termina en «… (+N caracteres)». */
export const PARENT_MAX = 500;

/** De qué es un comentario (#151): `pide` un cambio, `pregunta`, `informa` lo que ya pasó o `aprueba`. Lo clasifica el verificador. */
export const COMMENT_CLASSES: readonly CommentClass[] = ["pide", "pregunta", "informa", "aprueba"];
export const isCommentClass = (value: unknown): value is CommentClass => typeof value === "string" && (COMMENT_CLASSES as readonly string[]).includes(value);
/** Entra en la ronda como hallazgo: lo que pide o pregunta. Lo que informa o aprueba no pide nada. Sin clase (el verificador no dijo
 * nada o no dio resultado) también entra: ante la duda, es mejor una respuesta de más que un pedido perdido. */
export const entersRound = (kind: CommentClass | undefined): boolean => kind !== "informa" && kind !== "aprueba";

/** Un comentario que sólo aprueba o agradece: no hay nada que corregir. Ej.: «LGTM», «👍», «dale!», «gracias». Es el filtro barato,
 * antes del modelo: el que pasa de acá lo clasifica el verificador. */
const NOTHING_ASKED = /^(?:lgtm|ok(?:ay)?|dale|listo|genial|gracias|thanks|thank you|ship\s?it|aprobado|approved?|\+1|[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Variation_Selector}\p{Join_Control},\s])+[.!¡\s]*$/iu;
export const asksNothing = (text: string): boolean => NOTHING_ASKED.test(text.trim());

/** El id con el que el verificador nombra al comentario número `index` (desde 0) de los que recibe. Ej.: 0 → «c1». */
export const commentId = (index: number): string => `c${index + 1}`;

/** Lo que dijo el verificador de un comentario: su `id` y la clase, o `null` si dijo algo que no es una de las cuatro. */
export interface Classified { id: string; class: CommentClass | null }
/** La clase de cada comentario que le mandamos al verificador (`people`, en el orden en que se los mandamos), por su `key`. Uno que no
 * mencionó, al que le dio una clase que no existe o dos clases distintas, queda sin clase: entra en la ronda. */
export function classesOf(people: readonly Person[], said: readonly Classified[]): Map<string, CommentClass> {
	const keys = new Map(people.map((person, index) => [commentId(index), person.key])), seen = new Map<string, CommentClass | null>();
	for (const item of said) {
		const key = keys.get(item.id);
		if (key) seen.set(key, item.class === null || (seen.has(key) && seen.get(key) !== item.class) ? null : item.class);
	}
	return new Map([...seen].flatMap(([key, kind]) => kind ? [[key, kind] as const] : []));
}

/** Reparte los comentarios de una ronda: los que entran como hallazgos (`enter`) y los que no piden nada (`quiet`). */
export function sortByClass(people: readonly Person[], classes: ReadonlyMap<string, CommentClass>): { enter: Person[]; quiet: Person[] } {
	const enter: Person[] = [], quiet: Person[] = [];
	for (const person of people) (entersRound(classes.get(person.key)) ? enter : quiet).push(person);
	return { enter, quiet };
}

/** Cuántas `key` guarda el estado, como mucho: `handled` y `classified`. */
export const HANDLED_MAX = 5000;
/** Suma a `handled` los comentarios que ya trató una ronda o que no piden nada, así no se vuelven a leer, y les saca la clase guardada:
 * ya no hace falta. Es el único lugar donde se escribe `handled`. */
export function markHandled(state: Pick<FlowState, "handled" | "classified">, people: readonly Pick<Person, "key">[]): void {
	const keys = people.map((person) => person.key), done = new Set(keys);
	state.handled = [...new Set([...state.handled ?? [], ...keys])].slice(-HANDLED_MAX);
	if (!state.classified) return;
	state.classified = state.classified.filter((item) => !done.has(item.key));
	if (!state.classified.length) delete state.classified;
}
/** Guarda la clase de comentarios que todavía no entraron en una ronda: la ronda siguiente no los clasifica de nuevo. */
export function rememberClasses(state: Pick<FlowState, "classified">, classes: ReadonlyMap<string, CommentClass>): void {
	if (!classes.size) return;
	state.classified = [...(state.classified ?? []).filter((item) => !classes.has(item.key)), ...[...classes].map(([key, kind]) => ({ key, class: kind }))].slice(-HANDLED_MAX);
}

/** El link al comentario en GitHub, con lo que se sabe de él. Ej.: un comentario de una línea del diff, `line:7101` en el PR 100 de
 * test/repo → https://github.com/test/repo/pull/100#discussion_r7101. */
export function commentUrl(repo: string, numbers: { pr: number; issue: number }, person: Pick<Person, "kind" | "id">): string {
	const base = `https://github.com/${repo}`;
	switch (person.kind) {
		case "pr": return `${base}/pull/${numbers.pr}#issuecomment-${person.id}`;
		case "line": return `${base}/pull/${numbers.pr}#discussion_r${person.id}`;
		case "review": return `${base}/pull/${numbers.pr}#pullrequestreview-${person.id}`;
		case "issue": return `${base}/issues/${numbers.issue}#issuecomment-${person.id}`;
	}
}

/** `issue`: el issue del flujo y desde cuándo cuentan sus comentarios (cuando arrancó el flujo), sólo en la primera ronda.
 * `handled`: las `key` que ya entraron en una ronda o que el verificador clasificó como que no piden nada. Lo que devuelve todavía no
 * está clasificado (menos lo que `asksNothing` ya deja afuera). */
export async function peopleComments(g: GitHub, root: string, repo: string, scope: { pr: number; issue?: { number: number; since: string }; handled: readonly string[] }): Promise<Person[]> {
	const seen = new Set(scope.handled), candidates: Person[] = [];
	const take = (kind: Person["kind"], comment: RemoteComment, extra: Pick<Person, "path" | "line" | "thread" | "parent" | "parentCut"> = {}) => {
		const key = `${kind}:${comment.id}`;
		if (seen.has(key) || comment.bot || !comment.author || isOmiBody(comment.body)) return;
		// Uno cortado no se juzga por lo que queda: «LGTM» seguido de relleno y de un pedido no pide nada, o vacío, sólo si se lo ve entero. Entra.
		if (!comment.cut && (!comment.body.trim() || asksNothing(comment.body))) return;
		candidates.push({ key, kind, id: comment.id, author: comment.author, text: comment.body.trim(), ...(comment.cut ? { cut: comment.cut } : {}), ...extra });
	};
	for (const comment of await issueComments(g, root, repo, scope.pr)) take("pr", comment);
	// Una respuesta en un hilo se entiende con lo que responde, también si lo escribió una app: el comentario raíz es el de `thread`.
	const lines = await lineComments(g, root, repo, scope.pr), roots = new Map(lines.map((comment) => [comment.id, comment]));
	for (const comment of lines) {
		const root = comment.thread === comment.id ? undefined : roots.get(comment.thread), parent = root?.body.trim();
		// Si la raíz vino cortada, lo que responde no se ve entero: la respuesta entra sin clasificar.
		take("line", comment, { path: comment.path, ...(comment.line ? { line: comment.line } : {}), thread: comment.thread, ...(parent ? { parent: redact(parent) } : {}), ...(root?.cut ? { parentCut: true as const } : {}) });
	}
	for (const comment of await reviewBodies(g, root, repo, scope.pr)) take("review", comment);
	if (scope.issue) {
		const since = Date.parse(scope.issue.since);
		for (const comment of await issueComments(g, root, repo, scope.issue.number)) if (comment.at && Date.parse(comment.at) >= since) take("issue", comment);
	}
	// El permiso se pregunta una vez por autor.
	const allowed = new Map<string, boolean>(), people: Person[] = [];
	for (const person of candidates) {
		if (!allowed.has(person.author)) allowed.set(person.author, await canWrite(g, root, repo, person.author));
		if (allowed.get(person.author)) people.push(person);
	}
	return people;
}
