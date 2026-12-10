// Qué comentarios cuentan como hallazgos en una ronda de `pr` (#143): los del PR (generales, en líneas del diff y el cuerpo de las
// reviews) de personas con permiso de escritura (admin, maintain o write) que todavía no entraron en una ronda. La primera ronda
// lee también los del issue que llegaron después de arrancar el flujo: los de antes son la discusión del pedido. Los de OMI llevan
// su marcador en la primera línea y nunca cuentan, y tampoco los que no piden nada, como «LGTM» o «👍».
import { canWrite, issueComments, lineComments, reviewBodies, type RemoteComment } from "./github-comments.ts";
import type { GitHub } from "./github.ts";
import { isOmiBody } from "./review-comment.ts";
import type { Finding } from "./state.ts";

/** Un comentario de una persona, listo para ser un hallazgo. */
export interface Person { key: string; kind: NonNullable<Finding["comment"]>["kind"]; id: number; author: string; text: string; path?: string; line?: number; thread?: number }

/** Un comentario que sólo aprueba o agradece: no hay nada que corregir. Ej.: «LGTM», «👍», «dale!», «gracias». */
const NOTHING_ASKED = /^(?:lgtm|ok(?:ay)?|dale|listo|genial|gracias|thanks|thank you|ship\s?it|aprobado|approved?|\+1|[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D,\s])+[.!¡\s]*$/iu;
export const asksNothing = (text: string): boolean => NOTHING_ASKED.test(text.trim());

/** `issue`: el issue del flujo y desde cuándo cuentan sus comentarios (cuando arrancó el flujo), sólo en la primera ronda.
 * `handled`: las `key` que ya entraron en una ronda. */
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
