// GitHub de OMI Flow, por `gh`: el repo del flujo, el issue (leerlo o crearlo con el pedido), el PR draft de la rama y su
// merge (leer el PR con sus checks, pasarlo a listo y mergear el commit revisado) y los workflows de un lente de `pr` (dispararlos, listar y leer sus runs, bajar su
// artefacto). Los comentarios del PR van en github-comments.ts.
// Lo que vuelve de GitHub es dato: se valida antes de usarlo y nunca se ejecuta.
import { setTimeout as sleep } from "node:timers/promises";
import type { Runner } from "../core/exec.ts";
import { MERGE_METHODS, pathKind, type MergeMethod } from "./config.ts";
import { redact } from "./findings.ts";
import { SHA } from "./git.ts";
import { shorten } from "./words.ts";
import { terminalSafe } from "./terminal.ts";

export interface GitHub {
	runner: Runner; signal?: AbortSignal;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	/** Muestra el aviso y devuelve, si hace falta, cómo retirarlo al terminar la espera. */
	onRetry?: (reason: string, ms: number) => (() => void) | void;
	/** Una lectura para comprobar una escritura no tiene su propio presupuesto de reintentos. */
	verifyOnly?: true;
}
export type WriteCheck<T> = { arrived: T } | "absent" | "unknown";
export type VerifyWrite<T> = (g: GitHub) => Promise<WriteCheck<T>>;
/** `cut`: cuántos caracteres del cuerpo no entraron en `body` (la lectura sin `raw` guarda hasta `BODY_READ_MAX`); quien le pasa el pedido a un modelo lo suma a la marca de corte. */
export interface Issue { number: number; title: string; body: string; url: string; cut?: number }
/** Cuánto del cuerpo de un issue guarda una lectura sin `raw`: es lo que acepta el estado del flujo (`issue.body`, `intake.request`). */
const BODY_READ_MAX = 200_000;
export interface PullRequest { number: number; url: string; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; head: string; headSha: string }
/** `key`: workflow y nombre, sin el recorte de la etiqueta. El enlace y el inicio distinguen observaciones de ese check. */
export interface Check { key: string; name: string; state: "passed" | "failed" | "pending"; url: string; startedAt: string; actions?: { runId: number } }
/** El PR con lo que mira `merge`: si choca con la base, el commit del merge (si ya se mergeó) y los checks de su HEAD. */
export interface PullView extends PullRequest { conflicting: boolean; mergeCommit?: string; mergedAt?: string; checks: Check[] }

const ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" };
const RETRY_MS = [5000, 15_000, 45_000];
type Transient = number | "secondary rate limit" | "connection reset" | "timeout";

export class GitHubError extends Error {
	readonly transient: Transient | undefined;
	constructor(message: string, transient?: Transient) { super(message); this.transient = transient; }
}

function transientOf(stderr: string): Transient | undefined {
	const status = Number(/\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d\d)\b/i.exec(stderr)?.[1]);
	if (status === 500 || status === 502 || status === 503 || status === 504) return status;
	if ((Number.isNaN(status) || status === 403 || status === 429) && /\bsecondary rate limit\b/i.test(stderr)) return "secondary rate limit";
	if (!Number.isNaN(status)) return undefined;
	if (/\b(?:connection reset|connection refused|network is unreachable|no such host|error connecting to|unexpected EOF)\b/i.test(stderr)) return "connection reset";
	if (/\b(?:timeout|connection timed out|context deadline exceeded|operation timed out|request timed out)\b/i.test(stderr)) return "timeout";
	return undefined;
}
const retryReason = (why: Transient) => typeof why === "number" ? `GitHub respondió ${why}`
	: why === "secondary rate limit" ? "GitHub alcanzó el límite secundario"
	: why === "connection reset" ? "Se cortó la conexión con GitHub" : "Se agotó el tiempo de conexión con GitHub";

export async function gh<T = never>(g: GitHub, cwd: string, args: string[], write?: { write: true; input?: string; verify?: VerifyWrite<T> }): Promise<string | T> {
	const signal = g.signal ?? new AbortController().signal, input = write?.input;
	for (let attempt = 0; ; attempt++) {
		signal.throwIfAborted();
		const result = await g.runner.run("gh", args, { cwd, env: ENV, maxOutputBytes: 8 * 1024 * 1024, ...(g.signal ? { signal: g.signal } : {}), ...(input === undefined ? {} : { input }) })
			.catch((error: unknown) => { signal.throwIfAborted(); throw new GitHubError(error instanceof Error ? error.message : String(error)); });
		signal.throwIfAborted();
		if (result.code === 0) return result.stdout;
		const why = transientOf(result.stderr), stderr = result.stderr.trim();
		const error = new GitHubError(`GitHub no pudo completar gh ${args[0]} ${args[1]}${stderr ? `: ${stderr.split("\n").slice(-3).join(" ").slice(0, 600)}` : ""}`, why);
		if (why === undefined || g.verifyOnly || (write && !write.verify)) throw error;
		const delay = RETRY_MS[attempt];
		if (delay !== undefined) {
			const clear = g.onRetry?.(retryReason(why), delay);
			try { await (g.sleep ? g.sleep(delay, signal) : sleep(delay, undefined, { signal })); }
			finally { clear?.(); }
			signal.throwIfAborted();
		}
		if (write?.verify) {
			const verified = await write.verify({ ...g, verifyOnly: true }).catch(() => "unknown" as const);
			signal.throwIfAborted();
			if (typeof verified === "object") return verified.arrived;
			if (verified !== "absent") throw error;
		}
		if (delay === undefined) throw error;
	}
}
export function json(raw: string): unknown {
	try { return JSON.parse(raw); } catch { throw new Error("GitHub devolvió algo que no es JSON"); }
}
export const object = (value: unknown): Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Respuesta de GitHub inválida");
	return Object.fromEntries(Object.entries(value));
};
const ORIGIN = /^(?:git@github\.com:|https:\/\/github\.com\/|ssh:\/\/git@github\.com\/)([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/;

/** El repo de origin, si `gh` lo ve con issues y main como rama default. Forks y repos sin issues quedan afuera. */
export async function repoOf(g: GitHub, root: string): Promise<string> {
	const origin = await g.runner.run("git", ["-c", "core.fsmonitor=false", "remote", "get-url", "--push", "--all", "origin"], { cwd: root, ...(g.signal ? { signal: g.signal } : {}) });
	const urls = origin.stdout.trim().split("\n"), repo = ORIGIN.exec(urls[0] ?? "")?.[1];
	if (origin.code !== 0 || urls.length !== 1 || !repo) throw new Error("OMI Flow necesita un único origin en GitHub (github.com/owner/repo)");
	const data = object(json(await gh(g, root, ["repo", "view", repo, "--json", "nameWithOwner,hasIssuesEnabled,isFork,defaultBranchRef"])));
	if (typeof data.nameWithOwner !== "string" || data.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw new Error("gh apunta a otro repositorio");
	if (data.hasIssuesEnabled !== true) throw new Error(`${repo} no tiene issues habilitados: OMI Flow trabaja sobre un issue`);
	if (data.isFork === true) throw new Error(`${repo} es un fork: OMI Flow todavía no trabaja sobre forks`);
	if (object(data.defaultBranchRef).name !== "main") throw new Error(`La rama default de ${repo} no es main: OMI Flow sale de origin/main`);
	return data.nameWithOwner;
}

function issueOf(value: unknown, repo: string, number?: number, raw = false): Issue & { state: string } {
	const data = object(value);
	const n = data.number, url = data.url;
	if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || (number !== undefined && n !== number)) throw new Error("GitHub devolvió otro issue");
	if (typeof data.title !== "string" || !data.title.trim() || typeof data.body !== "string" || typeof url !== "string" || url.toLowerCase() !== `https://github.com/${repo}/issues/${n}`.toLowerCase()) throw new Error("Issue inválido");
	const safe = raw ? data.body : terminalSafe(data.body), cut = raw ? 0 : safe.length - BODY_READ_MAX;
	return { number: n, title: terminalSafe(data.title).slice(0, 2000), body: raw ? data.body : safe.slice(0, BODY_READ_MAX), ...(cut > 0 ? { cut } : {}), url, state: String(data.state) };
}

/** Lee el issue abierto. `raw`: el cuerpo tal como está en GitHub, sin sacarle controles (un \r de un CRLF, por ejemplo): para reescribirlo sin tocar el pedido byte a byte.
 * Para mostrarlo o dárselo a un modelo, el cuerpo sin controles (el de siempre). `closed`: también lo lee si está cerrado (para mirar su cuerpo, no para tomarlo). */
export async function readIssue(g: GitHub, root: string, repo: string, number: number, options: { raw?: boolean; closed?: boolean } = {}): Promise<Issue> {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("Número de issue inválido");
	const issue = issueOf(json(await gh(g, root, ["issue", "view", String(number), "--repo", repo, "--json", "number,title,body,url,state"])), repo, number, options.raw === true);
	if (issue.state !== "OPEN" && !options.closed) throw new Error(`El issue #${number} está cerrado`);
	return { number: issue.number, title: issue.title, body: issue.body, url: issue.url, ...(issue.cut ? { cut: issue.cut } : {}) };
}

/** Cuánto puede medir el pedido de un issue nuevo: un tope propio de OMI, no el de GitHub (que aceptó un cuerpo de 72 361 caracteres en #133). Deja lugar para la sección de OMI (issue-section.ts,
 * de hasta unos 12 000) bajo los 65 536 que documenta GitHub, así un issue nuevo entra siempre. Un issue que ya existe no se mide contra esto: OMI intenta la edición y mira qué dice GitHub (`bodyTooLong`). */
export const ISSUE_REQUEST_MAX = 50_000;
/** El título sale de la primera línea del pedido (o es `title`, si ya lo tiene) y se tapa antes de abreviarlo. El pedido es el texto tal cual:
 * se valida con una copia recortada y se guarda el original, así el cuerpo del issue lo lleva byte a byte. */
export function issueDraft(text: string, title?: string): { title: string; request: string } {
	const trimmed = text.trim();
	if (!trimmed) throw new Error("Falta el pedido: /omi-flow <qué hacer>");
	if (text.length > ISSUE_REQUEST_MAX) throw new Error(`El pedido es demasiado largo para un issue de GitHub: hasta ${ISSUE_REQUEST_MAX} caracteres, porque OMI le suma su sección`);
	const heading = title?.trim() || (trimmed.split("\n").find((line) => line.trim()) ?? trimmed);
	return { title: shorten(redact(heading), 80), request: text };
}
/** Crea el issue con ese título y cuerpo (que ya trae el pedido arriba y la sección de OMI, issue-section.ts) y devuelve su número y su link, sin leerlo de vuelta:
 * quien llama lo guarda apenas GitHub lo confirma, así un fallo después no deja un issue que nadie sabe que existe. */
export async function createIssue(g: GitHub, root: string, repo: string, draft: { title: string; body: string }): Promise<{ number: number; url: string }> {
	const url = (await gh(g, root, ["issue", "create", "--repo", repo, "--title", draft.title, "--body-file", "-"], { write: true, input: draft.body })).trim().split("\n").pop() ?? "";
	const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("No se pudo confirmar el issue creado; revisalo en GitHub antes de reintentar");
	return { number, url: `https://github.com/${repo}/issues/${number}` };
}

/** GitHub rechazó un cuerpo o un comentario por largo (ej.: «Body is too long (maximum is N characters)»). OMI no supone un tope: el de la documentación no es el real y puede cambiar. Se intenta y se mira qué dice GitHub. */
export const bodyTooLong = (error: unknown): boolean => error instanceof Error && /too long|maximum is [\d,. ]+ characters|exceeds the maximum/i.test(error.message);

/** El cuerpo del issue, reemplazado. */
export async function editIssueBody(g: GitHub, root: string, repo: string, number: number, body: string): Promise<void> {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("Número de issue inválido");
	await gh(g, root, ["issue", "edit", String(number), "--repo", repo, "--body-file", "-"], { write: true, input: body });
}

const EDITS = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){userContentEdits(first:20){nodes{createdAt editor{login}}}}}}";
const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
/** Quién editó por última vez el cuerpo del issue: de las últimas ediciones (`userContentEdits` de GraphQL), la más nueva que no es de `except`. OMI también edita el
 * cuerpo (su sección), así que el último editor a secas puede ser la cuenta que corre OMI y no quien tocó el pedido: `except` es esa cuenta. undefined: nadie más lo editó o
 * GitHub no dice quién. */
export async function lastEditedBy(g: GitHub, root: string, repo: string, number: number, except?: string): Promise<string | undefined> {
	if (!Number.isSafeInteger(number) || number < 1 || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) throw new Error("Issue inválido");
	const [owner, name] = repo.split("/") as [string, string];
	const reply = await gh(g, root, ["api", "graphql", "--hostname", "github.com", "-f", `query=${EDITS}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]);
	const nodes = object(object(object(object(json(reply)).data).repository).issue).userContentEdits;
	const list = nodes === null || nodes === undefined ? [] : object(nodes).nodes;
	const edits = (Array.isArray(list) ? list : []).flatMap((node: unknown) => {
		const item = object(node), login = item.editor === null || item.editor === undefined ? undefined : object(item.editor).login, at = typeof item.createdAt === "string" ? Date.parse(item.createdAt) : 0;
		return typeof login === "string" && LOGIN.test(login) ? [{ login, at: Number.isNaN(at) ? 0 : at }] : [];
	}).sort((a, b) => b.at - a.at);
	return edits.find((edit) => edit.login.toLowerCase() !== except?.toLowerCase())?.login;
}

/** Un PR de esta rama del repo; undefined si es de un fork que usa el mismo nombre de rama, que no es nuestro. */
function pullOf(data: Record<string, unknown>, repo: string, branch: string): PullRequest | undefined {
	if (data.isCrossRepository !== false || data.headRefName !== branch) return undefined;
	const number = data.number, state = data.state;
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || data.url !== `https://github.com/${repo}/pull/${number}`) throw new Error("PR inválido");
	if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new Error("Estado de PR inválido");
	if (typeof data.headRefOid !== "string") throw new Error("PR sin HEAD");
	return { number, url: data.url, state, isDraft: data.isDraft === true, head: branch, headSha: data.headRefOid };
}
const PR_LIST_LIMIT = 100;
async function branchPulls(g: GitHub, root: string, repo: string, branch: string): Promise<{ pulls: PullRequest[]; complete: boolean }> {
	const raw = json(await gh(g, root, ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", String(PR_LIST_LIMIT), "--json", "number,url,state,isDraft,headRefName,headRefOid,isCrossRepository"]));
	if (!Array.isArray(raw)) throw new Error("Lista de PRs inválida");
	const pulls = raw.flatMap((value) => {
		const data = object(value);
		if (g.verifyOnly && (typeof data.isCrossRepository !== "boolean" || data.headRefName !== branch)) throw new Error("PR inválido");
		return pullOf(data, repo, branch) ?? [];
	});
	// Los forks también ocupan lugares en la lista que devuelve gh.
	return { pulls, complete: raw.length < PR_LIST_LIMIT };
}
/** El PR abierto de la rama, si hay uno: así un corte no abre un segundo PR. Los de forks con la misma rama no cuentan. */
export async function findPullRequest(g: GitHub, root: string, repo: string, branch: string): Promise<PullRequest | undefined> {
	const { pulls } = await branchPulls(g, root, repo, branch);
	return pulls.find((pr) => pr.state === "OPEN") ?? pulls.find((pr) => pr.state === "MERGED");
}
export async function createDraftPullRequest(g: GitHub, root: string, repo: string, pr: { branch: string; title: string; body: string }): Promise<PullRequest> {
	const verify: VerifyWrite<PullRequest> = async (check) => {
		const { pulls, complete } = await branchPulls(check, root, repo, pr.branch), opened = pulls.find((p) => p.state === "OPEN");
		return opened ? { arrived: opened } : complete && !pulls.length ? "absent" : "unknown";
	};
	try {
		const result = await gh(g, root, ["pr", "create", "--repo", repo, "--draft", "--base", "main", "--head", pr.branch, "--title", pr.title, "--body-file", "-"], { write: true, input: pr.body, verify });
		if (typeof result !== "string") return result;
	} catch (error) {
		// Como antes, también puede haber llegado con un error no transitorio. Si era transitorio, gh ya lo comprobó.
		g.signal?.throwIfAborted();
		if (error instanceof GitHubError && error.transient === undefined) {
			const checked = await verify({ ...g, verifyOnly: true }).catch(() => "unknown" as const);
			g.signal?.throwIfAborted();
			if (typeof checked === "object") return checked.arrived;
		}
		throw error;
	}
	const created = await findPullRequest(g, root, repo, pr.branch);
	if (created?.state !== "OPEN") throw new Error("No se pudo confirmar el PR creado; buscalo por la rama antes de reintentar");
	return created;
}

// Un check run terminado en SUCCESS, NEUTRAL o SKIPPED pasa, como lo cuenta GitHub para la protección de la rama. Cualquier
// otra conclusión (FAILURE, CANCELLED, TIMED_OUT, ACTION_REQUIRED, STARTUP_FAILURE, STALE) es rojo: esperar no la arregla.
const PASSED = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const STATUS: Record<string, Check["state"]> = { SUCCESS: "passed", PENDING: "pending", EXPECTED: "pending", FAILURE: "failed", ERROR: "failed" };
const JOB_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/;
function checkOf(value: unknown, repo: string): Check {
	const data = object(value), run = data.__typename === "CheckRun";
	if (!run && data.__typename !== "StatusContext") throw new Error("Check de GitHub inválido");
	const name = run ? data.name : data.context, workflow = run && typeof data.workflowName === "string" ? data.workflowName : "";
	if (typeof name !== "string" || !name.trim()) throw new Error("Check de GitHub sin nombre");
	let state: Check["state"] | undefined;
	if (run) {
		if (typeof data.status !== "string") throw new Error("Check de GitHub sin estado");
		state = data.status !== "COMPLETED" ? "pending" : PASSED.has(String(data.conclusion)) ? "passed" : "failed";
	} else state = typeof data.state === "string" ? STATUS[data.state] : undefined;
	if (!state) throw new Error("Check de GitHub con un estado desconocido");
	const label = terminalSafe(workflow ? `${workflow} / ${name}` : name).replace(/\s+/g, " ").trim().slice(0, 200);
	// gh serializa un inicio ausente como la fecha cero de Go.
	const key = `${workflow}\0${name}`, startedAt = typeof data.startedAt === "string" && data.startedAt !== "0001-01-01T00:00:00Z" ? data.startedAt : "";
	const url = typeof data.detailsUrl === "string" ? data.detailsUrl : "", job = run && workflow.trim() ? JOB_URL.exec(url) : null;
	const id = Number(job?.[2]);
	const actions = job && job[0] === url && job[1]!.toLowerCase() === repo.toLowerCase() && Number.isSafeInteger(id) && Number.isSafeInteger(Number(job[3]))
		? { runId: id } : undefined;
	return { name: label, state, key, url, startedAt, ...(actions ? { actions } : {}) };
}
/** Vale la corrida más nueva. Un check en curso sin inicio puede ser la próxima corrida: no se tapa con un verde viejo. */
function latest(checks: readonly Check[]): Check[] {
	const by = new Map<string, Check>();
	const queued = (check: Check) => check.state === "pending" && !check.startedAt;
	for (const check of checks) {
		const seen = by.get(check.key);
		if (!seen || (queued(check) !== queued(seen) ? queued(check) : check.startedAt >= seen.startedAt)) by.set(check.key, check);
	}
	return [...by.values()];
}

/** El PR del flujo por número, con el commit del merge y los checks de su HEAD. Tiene que ser el de la rama del flujo. */
export async function readPull(g: GitHub, root: string, repo: string, number: number, branch: string): Promise<PullView> {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("Número de PR inválido");
	const data = object(json(await gh(g, root, ["pr", "view", String(number), "--repo", repo, "--json", "number,url,state,isDraft,headRefName,headRefOid,isCrossRepository,mergeable,mergeCommit,mergedAt,statusCheckRollup"])));
	const pr = pullOf(data, repo, branch);
	if (!pr || pr.number !== number) throw new Error(`El PR #${number} ya no es el de la rama ${branch}`);
	if (!SHA.test(pr.headSha)) throw new Error("PR con un HEAD inválido");
	const merge = data.mergeCommit === null || data.mergeCommit === undefined ? undefined : object(data.mergeCommit).oid;
	if (merge !== undefined && (typeof merge !== "string" || !SHA.test(merge))) throw new Error("Commit de merge inválido");
	const mergedAt = typeof data.mergedAt === "string" && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(data.mergedAt) ? data.mergedAt : undefined;
	const rollup = data.statusCheckRollup ?? [];
	if (!Array.isArray(rollup) || rollup.length > 1000) throw new Error("Checks del PR inválidos");
	return { ...pr, conflicting: data.mergeable === "CONFLICTING", ...(merge ? { mergeCommit: merge } : {}), ...(mergedAt ? { mergedAt } : {}), checks: latest(rollup.map((check) => checkOf(check, repo))) };
}

/** Pasa el PR draft a listo para revisar. */
export async function markReady(g: GitHub, root: string, repo: string, number: number): Promise<void> {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("Número de PR inválido");
	await gh(g, root, ["pr", "ready", String(number), "--repo", repo], { write: true });
}

/** Mergea el PR sólo si su HEAD sigue en `sha`: si avanzó, GitHub lo rechaza. Nunca con bypass de admin: la API de merge no
 * lo tiene y `gh pr merge --admin` no se usa. Si GitHub no puede (protección de la rama, conflictos, permisos), tira con su motivo. */
export async function mergePull(g: GitHub, root: string, repo: string, number: number, sha: string, method: MergeMethod): Promise<void> {
	if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !Number.isSafeInteger(number) || number < 1 || !SHA.test(sha) || !MERGE_METHODS.includes(method)) throw new Error("Merge inválido");
	await gh(g, root, ["api", `repos/${repo}/pulls/${number}/merge`, "--method", "PUT", "--hostname", "github.com", "-f", `sha=${sha}`, "-f", `merge_method=${method}`], { write: true });
}

const REPO_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOWS_DIR = ".github/workflows/";
const workflowFile = (workflow: string): string => {
	if (pathKind(workflow) !== "workflow") throw new Error("Workflow inválido");
	return workflow.slice(WORKFLOWS_DIR.length);
};
const checkedRepo = (repo: string): string => {
	if (!REPO_NAME.test(repo)) throw new Error("Repo inválido");
	return repo;
};
const runId = (id: number): string => {
	if (!Number.isSafeInteger(id) || id < 1) throw new Error("Número de run inválido");
	return String(id);
};

/** Confirma de qué commit es el run antes de pedir un rerun, sin usar la lectura de los lentes. */
export async function readRunHead(g: GitHub, root: string, repo: string, id: number): Promise<string> {
	const data = object(json(await gh(g, root, ["run", "view", runId(id), "--repo", checkedRepo(repo), "--json", "databaseId,headSha"])));
	if (data.databaseId !== id || typeof data.headSha !== "string" || !SHA.test(data.headSha)) throw new Error("GitHub devolvió otro run o no informó un SHA válido");
	return data.headSha;
}

/** Reintenta sólo los jobs fallidos del run. Si se perdió la respuesta, `gh` no vuelve a mandar el pedido. */
export async function rerunFailed(g: GitHub, root: string, repo: string, id: number): Promise<void> {
	await gh(g, root, ["run", "rerun", runId(id), "--failed", "--repo", checkedRepo(repo)], { write: true });
}

// Los workflows de un lente de `pr` (workflow-lens.ts): `gh` no devuelve el run que dispara, así que se lo busca después por su `run-name`.
/** Un run de un workflow como lo cuenta `gh run list` o `gh run view`. `createdAt`: milisegundos desde la época. `conclusion` es "" mientras el run no terminó. */
export interface WorkflowRun { id: number; title: string; createdAt: number; status: string; conclusion: string; attempt?: number }
const RUN_FIELDS = "databaseId,displayTitle,createdAt,status,conclusion,attempt";
function runOf(value: unknown): WorkflowRun {
	const data = object(value), id = data.databaseId, title = data.displayTitle, created = typeof data.createdAt === "string" ? Date.parse(data.createdAt) : Number.NaN, attempt = data.attempt;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || typeof title !== "string" || Number.isNaN(created) || typeof data.status !== "string") throw new Error("Run de GitHub inválido");
	return { id, title, createdAt: created, status: data.status, conclusion: typeof data.conclusion === "string" ? data.conclusion : "", ...(typeof attempt === "number" && Number.isSafeInteger(attempt) && attempt >= 1 ? { attempt } : {}) };
}

/** Dispara `workflow` (la ruta de un `.yml` de .github/workflows/) con `workflow_dispatch` en la rama `ref`, con esos inputs. `gh workflow run` acepta el nombre del archivo, el del workflow o su id, no la ruta:
 * va el nombre del archivo, como en `listWorkflowRuns`. Ej.: `gh workflow run claude-review.yml --ref main -f pr=7 -f sha=… -f correlation_id=…`.
 * `gh` no dice qué run creó: quien lo dispara lo busca con `listWorkflowRuns`. */
export async function dispatchWorkflow(g: GitHub, root: string, repo: string, workflow: string, ref: string, inputs: Readonly<Record<string, string>>): Promise<void> {
	const file = workflowFile(workflow);
	if (!/^[A-Za-z0-9][A-Za-z0-9_./-]{0,254}$/.test(ref)) throw new Error("Rama inválida");
	const fields = Object.entries(inputs).flatMap(([key, value]) => {
		if (!/^[a-z][a-z0-9_]{0,63}$/.test(key) || value.includes("\0")) throw new Error("Input de workflow inválido");
		return ["-f", `${key}=${value}`];
	});
	await gh(g, root, ["workflow", "run", file, "--repo", checkedRepo(repo), "--ref", ref, ...fields], { write: true });
}

/** Los últimos runs de `workflow` disparados a mano (`workflow_dispatch`), los más nuevos primero. */
export async function listWorkflowRuns(g: GitHub, root: string, repo: string, workflow: string): Promise<WorkflowRun[]> {
	const raw = json(await gh(g, root, ["run", "list", "--repo", checkedRepo(repo), "--workflow", workflowFile(workflow), "--event", "workflow_dispatch", "--limit", "100", "--json", RUN_FIELDS]));
	if (!Array.isArray(raw) || raw.length > 100) throw new Error("Lista de runs inválida");
	return raw.map(runOf);
}

/** Un run por su id: en qué estado está y, si terminó, cómo. */
export async function readWorkflowRun(g: GitHub, root: string, repo: string, id: number): Promise<WorkflowRun> {
	return runOf(json(await gh(g, root, ["run", "view", runId(id), "--repo", checkedRepo(repo), "--json", RUN_FIELDS])));
}

/** Baja el artefacto `name` del run a `directory` (que ya existe y está vacío): sus archivos quedan ahí, sin subcarpeta. Lo que trae es dato: lo valida quien lo lee. */
export async function downloadArtifact(g: GitHub, root: string, repo: string, id: number, name: string, directory: string): Promise<void> {
	if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(name)) throw new Error("Nombre de artefacto inválido");
	await gh(g, root, ["run", "download", runId(id), "--repo", checkedRepo(repo), "--name", name, "--dir", directory], { write: true });
}
