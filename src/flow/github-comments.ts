// Los comentarios del PR y del issue de OMI Flow (#143), por `gh`. Lecturas: los generales, los de líneas del diff, el cuerpo de las
// reviews y el permiso de cada autor. Escrituras: el comentario de la ronda (y editarlo), la respuesta a un comentario, cerrar un hilo y editar
// el cuerpo del PR. Lo que vuelve de GitHub es dato: se valida antes de usarlo y nunca se ejecuta.
import { redact } from "./findings.ts";
import { gh, GitHubError, json, object, type GitHub, type VerifyWrite } from "./github.ts";
import { terminalSafe } from "./terminal.ts";

/** Un comentario de GitHub. `bot`: lo escribió una app, no una persona. `at`: cuándo se escribió, si GitHub lo dice. `cut`: cuántos caracteres le faltan:
 * el cuerpo pasaba `MAX_BODY` y `body` es sólo el principio; lo que falta podría ser lo que importa. `bodyUnavailable` distingue un cuerpo ausente de uno vacío. */
export interface RemoteComment { id: number; author: string; bot: boolean; body: string; at?: string; cut?: number; bodyUnavailable?: true }
/** Un comentario en una línea del diff; `thread` es el comentario raíz de su hilo. */
export interface LineComment extends RemoteComment { path: string; line?: number; thread: number }

const MAX_ITEMS = 2000, MAX_BODY = 20000;
/** Una racha de 100 espacios o más es relleno, no texto: va como uno solo, así no gasta el tope del cuerpo ni lo que ve quien lo lee. Ej.: «Corregido.»,
 * 20 000 espacios y «pero falta el test» llega como «Corregido. pero falta el test», no como «Corregido.». */
const PADDING = /\s{100,}/g;
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const id = (value: unknown, what: string): number => {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new Error(`${what} inválido`);
	return value;
};
function check(repo: string, ...numbers: number[]): void {
	if (!REPO.test(repo)) throw new Error("Repo inválido");
	for (const number of numbers) id(number, "Número");
}

/** Todas las páginas de una lista de la API, aplanadas. */
async function list(g: GitHub, root: string, path: string): Promise<Record<string, unknown>[]> {
	const pages = json(await gh(g, root, ["api", path, "--hostname", "github.com", "--paginate", "--slurp"]));
	if (!Array.isArray(pages)) throw new Error("Respuesta de GitHub inválida");
	const items = pages.flatMap((page: unknown) => { if (!Array.isArray(page)) throw new Error("Respuesta de GitHub inválida"); return page; });
	if (items.length > MAX_ITEMS) throw new Error("GitHub devolvió demasiados comentarios para leerlos");
	return items.map(object);
}
function remote(item: Record<string, unknown>, redactBody = false): RemoteComment {
	const user = item.user === null || item.user === undefined ? undefined : object(item.user);
	const body = item.body ?? "";
	if (typeof body !== "string") throw new Error("Comentario de GitHub inválido");
	const login = typeof user?.login === "string" ? user.login : "";
	const at = [item.created_at, item.submitted_at].find((value): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value)));
	const text = terminalSafe(body);
	// Para el pedido: ni el relleno ni el corte deben borrar el contexto necesario para reconocer un secreto.
	const safe = (redactBody ? redact(text) : text).replace(PADDING, " ");
	return { id: id(item.id, "Comentario"), author: login, bot: !user || user.type === "Bot" || login.endsWith("[bot]"), body: safe.slice(0, MAX_BODY), ...(item.body === null || item.body === undefined ? { bodyUnavailable: true } : {}), ...(safe.length > MAX_BODY ? { cut: safe.length - MAX_BODY } : {}), ...(at ? { at } : {}) };
}

/** Los comentarios generales de un PR o de un issue (en GitHub, los de un PR son los de su issue). */
export async function issueComments(g: GitHub, root: string, repo: string, number: number, options: { redactBody?: boolean } = {}): Promise<RemoteComment[]> {
	check(repo, number);
	return (await list(g, root, `repos/${repo}/issues/${number}/comments`)).map((item) => remote(item, options.redactBody));
}
/** Los comentarios en líneas del diff de un PR. */
export async function lineComments(g: GitHub, root: string, repo: string, pr: number): Promise<LineComment[]> {
	check(repo, pr);
	return (await list(g, root, `repos/${repo}/pulls/${pr}/comments`)).map((item) => {
		const base = remote(item), reply = item.in_reply_to_id, line = item.line ?? item.original_line;
		if (typeof item.path !== "string") throw new Error("Comentario de GitHub sin archivo");
		return { ...base, path: terminalSafe(item.path).slice(0, 4096), ...(typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? { line } : {}), thread: typeof reply === "number" ? id(reply, "Hilo") : base.id };
	});
}
/** El cuerpo de las reviews de un PR; una review sin texto no cuenta. */
export async function reviewBodies(g: GitHub, root: string, repo: string, pr: number): Promise<RemoteComment[]> {
	check(repo, pr);
	return (await list(g, root, `repos/${repo}/pulls/${pr}/reviews`)).map((item) => remote(item)).filter((review) => review.body.trim());
}

const WRITE = new Set(["admin", "maintain", "write"]);
/** La persona tiene permiso de escritura (admin, maintain o write). Una app o un usuario que GitHub no encuentra, no. */
export async function canWrite(g: GitHub, root: string, repo: string, login: string): Promise<boolean> {
	check(repo);
	if (!LOGIN.test(login)) return false;
	let raw: string;
	try { raw = await gh(g, root, ["api", `repos/${repo}/collaborators/${login}/permission`, "--hostname", "github.com"]); }
	catch (error) { if (error instanceof Error && /HTTP 404/.test(error.message)) return false; throw error; }
	const data = object(json(raw));
	if (typeof data.permission !== "string") throw new Error("Permiso de GitHub inválido");
	return WRITE.has(data.permission) || (typeof data.role_name === "string" && WRITE.has(data.role_name));
}

/** El login de quien usa `gh`: el autor de lo que publica OMI. undefined si GitHub no lo dice (por ejemplo, con el token de una app). */
export async function viewer(g: GitHub, root: string): Promise<string | undefined> {
	try {
		const login = object(json(await gh(g, root, ["api", "user", "--hostname", "github.com"]))).login;
		return typeof login === "string" && LOGIN.test(login) ? login : undefined;
	} catch (error) { if (g.signal?.aborted) throw error; return undefined; }
}
/** GitHub no deja publicar ahí: el comentario ya no existe (404) o la conversación está bloqueada (403). Reintentar no cambia nada. */
export const unreachable = (error: unknown): boolean => error instanceof Error && /HTTP 40[34]\b/.test(error.message)
	&& !(error instanceof GitHubError && error.transient === "secondary rate limit");

/** Un comentario general en el PR, o en el issue. Devuelve su link (`…#issuecomment-<id>`), de `gh` o del verificador si se recuperó tras un fallo. */
export async function postComment(g: GitHub, root: string, repo: string, target: { kind: "pr" | "issue"; number: number }, body: string, verify?: VerifyWrite<string>): Promise<string> {
	check(repo, target.number);
	return gh(g, root, [target.kind, "comment", String(target.number), "--repo", repo, "--body-file", "-"], { write: true, input: body, ...(verify ? { verify } : {}) });
}
/** El id del comentario que publicó `postComment`, de lo que imprimió `gh`; undefined si no trae un link a un comentario. */
export function postedId(output: string): number | undefined {
	const id = Number(/#issuecomment-(\d+)\s*$/.exec(output.trim())?.[1]);
	return Number.isSafeInteger(id) && id >= 1 ? id : undefined;
}
/** Una respuesta en el hilo de una línea del diff. `thread` es el comentario raíz. */
export async function replyInThread(g: GitHub, root: string, repo: string, pr: number, thread: number, body: string, verify?: VerifyWrite<string>): Promise<void> {
	check(repo, pr, thread);
	await gh(g, root, ["api", `repos/${repo}/pulls/${pr}/comments/${thread}/replies`, "--method", "POST", "--hostname", "github.com", "--input", "-"], { write: true, input: JSON.stringify({ body }), ...(verify ? { verify } : {}) });
}
/** El comentario general `comment` (su id de la API, el de `RemoteComment`), con el cuerpo reemplazado. */
export async function editComment(g: GitHub, root: string, repo: string, comment: number, body: string): Promise<void> {
	check(repo, comment);
	await gh(g, root, ["api", `repos/${repo}/issues/comments/${comment}`, "--method", "PATCH", "--hostname", "github.com", "--input", "-"], { write: true, input: JSON.stringify({ body }) });
}
/** El cuerpo del PR, reemplazado. */
export async function editBody(g: GitHub, root: string, repo: string, pr: number, body: string): Promise<void> {
	check(repo, pr);
	await gh(g, root, ["pr", "edit", String(pr), "--repo", repo, "--body-file", "-"], { write: true, input: body });
}

const THREADS = "query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:100,after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved comments(first:100){nodes{databaseId}}}}}}}";
const RESOLVE = "mutation($thread:ID!){resolveReviewThread(input:{threadId:$thread}){thread{id isResolved}}}";
const array = (value: unknown): unknown[] => { if (!Array.isArray(value)) throw new Error("Respuesta de GitHub inválida"); return value; };

/** Cierra el hilo que tiene ese comentario (GraphQL `resolveReviewThread`). false: GitHub no tiene un hilo con ese comentario. */
export async function resolveThread(g: GitHub, root: string, repo: string, pr: number, comment: number): Promise<boolean> {
	check(repo, pr, comment);
	const [owner, name] = repo.split("/") as [string, string];
	let after: string | undefined;
	for (let page = 0; page < 20; page++) {
		const reply = await gh(g, root, ["api", "graphql", "--hostname", "github.com", "-f", `query=${THREADS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`, ...(after ? ["-f", `after=${after}`] : [])]);
		const threads = object(object(object(object(json(reply)).data).repository).pullRequest).reviewThreads;
		const { nodes, pageInfo } = object(threads);
		for (const node of array(nodes).map(object)) {
			if (!array(object(node.comments).nodes).some((c) => object(c).databaseId === comment)) continue;
			if (typeof node.id !== "string") throw new Error("Hilo de GitHub inválido");
			if (node.isResolved === true) return true;
			const done = await gh(g, root, ["api", "graphql", "--hostname", "github.com", "-f", `query=${RESOLVE}`, "-f", `thread=${node.id}`], { write: true });
			const thread = object(object(object(object(json(done)).data).resolveReviewThread).thread);
			if (thread.isResolved !== true) throw new Error("GitHub no cerró el hilo");
			return true;
		}
		const next = object(pageInfo);
		if (next.hasNextPage !== true || typeof next.endCursor !== "string") return false;
		after = next.endCursor;
	}
	return false;
}
