// Qué comentarios cuentan como hallazgos en una ronda de `pr` (#143): los del PR (generales, en líneas del diff y el cuerpo de las
// reviews) de personas con permiso de escritura (admin, maintain o write) que todavía no entraron en una ronda. La primera ronda
// lee también los del issue que llegaron después de arrancar el flujo: los de antes son la discusión del pedido. Los de OMI llevan
// su marcador en la primera línea y nunca cuentan, y tampoco los que no piden nada, como «LGTM» o «👍». Los demás se clasifican antes
// de entrar en la ronda (#151): uno que sólo informa («Corregido en abc1234») no es un hallazgo, y el que clasifica es un modelo.
import { canWrite, issueComments, lineComments, reviewBodies, type RemoteComment } from "./github-comments.ts";
import type { GitHub } from "./github.ts";
import { isOmiBody } from "./review-comment.ts";
import type { Finding } from "./state.ts";

/** Un comentario de una persona, listo para ser un hallazgo. */
export interface Person { key: string; kind: NonNullable<Finding["comment"]>["kind"]; id: number; author: string; text: string; path?: string; line?: number; thread?: number }

/** De qué es un comentario (#151): `pide` un cambio, `pregunta`, `informa` lo que ya pasó o `aprueba`. Lo clasifica el verificador. */
export const COMMENT_CLASSES = ["pide", "pregunta", "informa", "aprueba"] as const;
export type CommentClass = (typeof COMMENT_CLASSES)[number];
export const isCommentClass = (value: unknown): value is CommentClass => typeof value === "string" && (COMMENT_CLASSES as readonly string[]).includes(value);
/** Entra en la ronda como hallazgo: lo que pide o pregunta. Lo que informa o aprueba no pide nada. Sin clase (el verificador no dijo
 * nada o no dio resultado) también entra: ante la duda, es mejor una respuesta de más que un pedido perdido. */
export const entersRound = (kind: CommentClass | undefined): boolean => kind !== "informa" && kind !== "aprueba";

/** Un comentario que sólo aprueba o agradece: no hay nada que corregir. Ej.: «LGTM», «👍», «dale!», «gracias». Es el filtro barato,
 * antes del modelo: el que pasa de acá lo clasifica el verificador. */
const NOTHING_ASKED = /^(?:lgtm|ok(?:ay)?|dale|listo|genial|gracias|thanks|thank you|ship\s?it|aprobado|approved?|\+1|[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D,\s])+[.!¡\s]*$/iu;
export const asksNothing = (text: string): boolean => NOTHING_ASKED.test(text.trim());

/** El id con el que el verificador nombra al comentario número `index` (desde 0) de los que recibe. Ej.: 0 → «c1». */
export const commentId = (index: number): string => `c${index + 1}`;

/** La clase que dijo el verificador de cada comentario, por su `key`. Un comentario que no mencionó, o al que le dio dos clases
 * distintas, queda sin clase: entra en la ronda. */
export function classesOf(people: readonly Person[], said: readonly { id: string; class: CommentClass }[]): Map<string, CommentClass> {
	const keys = new Map(people.map((person, index) => [commentId(index), person.key])), seen = new Map<string, CommentClass | undefined>();
	for (const item of said) {
		const key = keys.get(item.id);
		if (key) seen.set(key, seen.has(key) && seen.get(key) !== item.class ? undefined : item.class);
	}
	return new Map([...seen].flatMap(([key, kind]) => kind ? [[key, kind] as const] : []));
}

/** Reparte los comentarios de una ronda: los que entran como hallazgos (`enter`) y los que no piden nada (`quiet`). */
export function sortByClass(people: readonly Person[], classes: ReadonlyMap<string, CommentClass>): { enter: Person[]; quiet: Person[] } {
	const enter: Person[] = [], quiet: Person[] = [];
	for (const person of people) (entersRound(classes.get(person.key)) ? enter : quiet).push(person);
	return { enter, quiet };
}

/** `issue`: el issue del flujo y desde cuándo cuentan sus comentarios (cuando arrancó el flujo), sólo en la primera ronda.
 * `handled`: las `key` que ya entraron en una ronda o que el verificador clasificó como que no piden nada. Lo que devuelve todavía no
 * está clasificado (menos lo que `asksNothing` ya deja afuera). */
export async function peopleComments(g: GitHub, root: string, repo: string, scope: { pr: number; issue?: { number: number; since: string }; handled: readonly string[] }): Promise<Person[]> {
	const seen = new Set(scope.handled), candidates: Person[] = [];
	const take = (kind: Person["kind"], comment: RemoteComment, extra: Pick<Person, "path" | "line" | "thread"> = {}) => {
		const key = `${kind}:${comment.id}`;
		if (seen.has(key) || comment.bot || !comment.author || !comment.body.trim() || isOmiBody(comment.body) || asksNothing(comment.body)) return;
		candidates.push({ key, kind, id: comment.id, author: comment.author, text: comment.body.trim(), ...extra });
	};
	for (const comment of await issueComments(g, root, repo, scope.pr)) take("pr", comment);
	for (const comment of await lineComments(g, root, repo, scope.pr)) take("line", comment, { path: comment.path, ...(comment.line ? { line: comment.line } : {}), thread: comment.thread });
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
