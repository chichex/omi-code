// Qué comentarios cuentan como hallazgos en una ronda de `pr` (#143): los del PR (generales, en líneas del diff y el cuerpo de las
// reviews) de personas con permiso de escritura (admin, maintain o write) que todavía no entraron en una ronda. La primera ronda
// lee también los del issue que llegaron después de arrancar el flujo: los de antes son la discusión del pedido. Los de OMI llevan
// su marcador en la primera línea y nunca cuentan, y tampoco los que no piden nada, como «LGTM» o «👍». Los demás se clasifican antes
// de entrar en la ronda (#151): uno que sólo informa («Corregido en abc1234») no es un hallazgo, y el que clasifica es un modelo.
import { createHash } from "node:crypto";
import { canWrite, issueComments, lineComments, reviewBodies, viewer, type RemoteComment } from "./github-comments.ts";
import { lastEditedBy, readIssue, type GitHub } from "./github.ts";
import { redact } from "./findings.ts";
import { sameRequest, splitIssueBody } from "./issue-section.ts";
import { isOmiBody } from "./review-comment.ts";
import { terminalSafe } from "./terminal.ts";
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
		// Una edición del pedido no tiene un comentario propio: el link es el del issue.
		case "edit": return `${base}/issues/${numbers.issue}`;
	}
}

/** Un comentario cuenta si no lo vio ya una ronda (`seen`), no es de una app ni de OMI (su marcador está en la primera línea) y pide algo: uno que se ve entero y
 * está vacío o sólo aplaude no cuenta. Uno cortado no se juzga por lo que queda: entra. */
function candidateOf(kind: Person["kind"], comment: RemoteComment, seen: ReadonlySet<string>, extra: Pick<Person, "path" | "line" | "thread" | "parent" | "parentCut"> = {}): Person | undefined {
	const key = `${kind}:${comment.id}`;
	if (seen.has(key) || comment.bot || !comment.author || isOmiBody(comment.body)) return undefined;
	if (!comment.cut && (!comment.body.trim() || asksNothing(comment.body))) return undefined;
	return { key, kind, id: comment.id, author: comment.author, text: comment.body.trim(), ...(comment.cut ? { cut: comment.cut } : {}), ...extra };
}
/** De los candidatos, los de autores con permiso de escritura; se pregunta una vez por autor. */
async function withWrite(g: GitHub, root: string, repo: string, candidates: readonly Person[]): Promise<Person[]> {
	const allowed = new Map<string, boolean>(), people: Person[] = [];
	for (const person of candidates) {
		if (!allowed.has(person.author)) allowed.set(person.author, await canWrite(g, root, repo, person.author));
		if (allowed.get(person.author)) people.push(person);
	}
	return people;
}

/** Los comentarios del issue que cuentan como parte del pedido en `disambiguation`: los de personas con permiso de escritura, con la misma regla que en
 * `pr`. Los de OMI y los de apps no cuentan. */
export async function issueRequestComments(g: GitHub, root: string, repo: string, issue: number): Promise<Person[]> {
	const none = new Set<string>();
	return withWrite(g, root, repo, (await issueComments(g, root, repo, issue, { redactBody: true })).flatMap((comment) => candidateOf("issue", comment, none) ?? []));
}

/** Cuánto de lo de alrededor del cambio se muestra de cada lado, en caracteres. */
const EDIT_CONTEXT = 300;
/** Lo que rodea `value[from..to]`, sin partir palabras y con «…» donde se corta. */
function around(value: string, from: number, to: number): string {
	let left = Math.max(0, from - EDIT_CONTEXT), right = Math.min(value.length, to + EDIT_CONTEXT);
	while (left > 0 && left < from && !/\s/.test(value[left - 1]!)) left++;
	while (right < value.length && right > to && !/\s/.test(value[right]!)) right--;
	return `${left > 0 ? "…" : ""}${value.slice(left, right).trim()}${right < value.length ? "…" : ""}`;
}
/** Lo que cambió entre dos versiones ya tapadas de un pedido: la zona que cambió (con las palabras enteras: «des» de «desactivar TLS» no se entiende
 * solo) con lo que la rodea, cómo dice ahora y cómo decía. Si el tapado oculta todo el cambio, sólo se avisa que hubo una edición. */
function editText(before: string, after: string): string {
	if (before === after) return "Editó el pedido del issue.";
	const max = Math.min(before.length, after.length);
	let start = 0, end = 0;
	while (start < max && before[start] === after[start]) start++;
	while (end < max - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
	while (start > 0 && !/\s/.test(after[start - 1]!)) start--;
	let afterEnd = after.length - end, beforeEnd = before.length - end;
	while (afterEnd < after.length && !/\s/.test(after[afterEnd]!)) { afterEnd++; beforeEnd++; }
	return `Editó el pedido del issue.\nAhora dice: «${around(after, start, afterEnd)}»\nAntes decía: «${around(before, start, beforeEnd)}»`;
}
/** Si alguien editó el pedido del issue por fuera de la sección de OMI después de `disambiguation` (el pedido de ahora no es el que guardó el estado, `saved`), eso
 * cuenta como un comentario suyo, que después pasa por el permiso como cualquier autor. Quien lo editó es el último editor del cuerpo que no es la cuenta que corre OMI: OMI
 * también lo edita (su sección) y a veces después de la persona (`userContentEdits` de GraphQL). Sin saber quién fue, no cuenta. El cuerpo se lee aunque el issue ya esté cerrado:
 * eso no frena la ronda. */
export async function issueEdit(g: GitHub, root: string, repo: string, issue: number, saved: string): Promise<Person | undefined> {
	const now = terminalSafe(splitIssueBody((await readIssue(g, root, repo, issue, { closed: true })).body).request);
	if (sameRequest(now, saved)) return undefined;
	const author = await lastEditedBy(g, root, repo, issue, await viewer(g, root));
	return author ? { key: `edit:${createHash("sha256").update(now.trimEnd()).digest("hex").slice(0, 12)}`, kind: "edit", id: 1, author, text: editText(redact(terminalSafe(saved)), redact(now)) } : undefined;
}

/** `issue`: el issue del flujo y desde cuándo cuentan sus comentarios (cuando arrancó el flujo), sólo en la primera ronda. Con `request` (el pedido que
 * guardó el estado), cuenta también una edición del pedido por fuera de la sección de OMI.
 * `handled`: las `key` que ya entraron en una ronda o que el verificador clasificó como que no piden nada. Lo que devuelve todavía no
 * está clasificado (menos lo que `asksNothing` ya deja afuera). */
export async function peopleComments(g: GitHub, root: string, repo: string, scope: { pr?: number; issue?: { number: number; since: string; request?: string }; handled: readonly string[] }): Promise<Person[]> {
	const seen = new Set(scope.handled), candidates: Person[] = [];
	const take = (kind: Person["kind"], comment: RemoteComment, extra: Pick<Person, "path" | "line" | "thread" | "parent" | "parentCut"> = {}) => {
		const person = candidateOf(kind, comment, seen, extra);
		if (person) candidates.push(person);
	};
	// Sin PR (las rondas de `plan`, #177) sólo cuentan los comentarios del issue y las ediciones de su pedido.
	if (scope.pr !== undefined) {
		for (const comment of await issueComments(g, root, repo, scope.pr)) take("pr", comment);
		// Una respuesta en un hilo se entiende con lo que responde, también si lo escribió una app: el comentario raíz es el de `thread`.
		const lines = await lineComments(g, root, repo, scope.pr), roots = new Map(lines.map((comment) => [comment.id, comment]));
		for (const comment of lines) {
			const parentRoot = comment.thread === comment.id ? undefined : roots.get(comment.thread), parent = parentRoot?.body.trim();
			// Si la raíz vino cortada, lo que responde no se ve entero: la respuesta entra sin clasificar.
			take("line", comment, { path: comment.path, ...(comment.line ? { line: comment.line } : {}), thread: comment.thread, ...(parent ? { parent: redact(parent) } : {}), ...(parentRoot?.cut ? { parentCut: true as const } : {}) });
		}
		for (const comment of await reviewBodies(g, root, repo, scope.pr)) take("review", comment);
	}
	if (scope.issue) {
		const since = Date.parse(scope.issue.since);
		for (const comment of await issueComments(g, root, repo, scope.issue.number)) if (comment.at && Date.parse(comment.at) >= since) take("issue", comment);
		const edit = scope.issue.request === undefined ? undefined : await issueEdit(g, root, repo, scope.issue.number, scope.issue.request);
		if (edit && !seen.has(edit.key)) candidates.push(edit);
	}
	return withWrite(g, root, repo, candidates);
}
