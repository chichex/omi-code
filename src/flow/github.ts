// GitHub de OMI Flow, por `gh`: el repo del flujo, el issue (leerlo o crearlo con el pedido) y el PR draft de la rama.
// Lo que vuelve de GitHub es dato: se valida antes de usarlo y nunca se ejecuta.
import type { Runner } from "../core/exec.ts";
import { shorten } from "../harness/words.ts";
import { terminalSafe } from "./terminal.ts";

export interface GitHub { runner: Runner; signal?: AbortSignal }
export interface Issue { number: number; title: string; body: string; url: string }
export interface PullRequest { number: number; url: string; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; head: string; headSha: string }

const ENV = { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" };
async function gh(g: GitHub, cwd: string, args: string[], input?: string): Promise<string> {
	g.signal?.throwIfAborted();
	const result = await g.runner.run("gh", args, { cwd, env: ENV, maxOutputBytes: 8 * 1024 * 1024, ...(g.signal ? { signal: g.signal } : {}), ...(input === undefined ? {} : { input }) });
	if (result.code !== 0) throw new Error(`GitHub no pudo completar gh ${args[0]} ${args[1]}${result.stderr.trim() ? `: ${result.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 600)}` : ""}`);
	return result.stdout;
}
function json(raw: string): unknown {
	try { return JSON.parse(raw); } catch { throw new Error("GitHub devolvió algo que no es JSON"); }
}
const object = (value: unknown): Record<string, unknown> => {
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

function issueOf(value: unknown, repo: string, number?: number): Issue & { state: string } {
	const data = object(value);
	const n = data.number, url = data.url;
	if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || (number !== undefined && n !== number)) throw new Error("GitHub devolvió otro issue");
	if (typeof data.title !== "string" || !data.title.trim() || typeof data.body !== "string" || typeof url !== "string" || url.toLowerCase() !== `https://github.com/${repo}/issues/${n}`.toLowerCase()) throw new Error("Issue inválido");
	return { number: n, title: terminalSafe(data.title).slice(0, 2000), body: terminalSafe(data.body).slice(0, 200000), url, state: String(data.state) };
}

export async function readIssue(g: GitHub, root: string, repo: string, number: number): Promise<Issue> {
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("Número de issue inválido");
	const issue = issueOf(json(await gh(g, root, ["issue", "view", String(number), "--repo", repo, "--json", "number,title,body,url,state"])), repo, number);
	if (issue.state !== "OPEN") throw new Error(`El issue #${number} está cerrado`);
	return { number: issue.number, title: issue.title, body: issue.body, url: issue.url };
}

/** El título sale de la primera línea del pedido; el cuerpo es el pedido entero. Ej.: «arreglá el login\n…» → «arreglá el login». */
export function issueDraft(text: string): { title: string; body: string } {
	const request = text.trim();
	if (!request) throw new Error("Falta el pedido: /omi-flow <qué hacer>");
	if (request.length > 60000) throw new Error("El pedido es demasiado largo para un issue de GitHub");
	return { title: shorten(request.split("\n").find((line) => line.trim()) ?? request, 80), body: `${request}\n\n<!-- omi-flow:request -->\n` };
}
export async function createIssue(g: GitHub, root: string, repo: string, text: string): Promise<Issue> {
	const draft = issueDraft(text);
	const url = (await gh(g, root, ["issue", "create", "--repo", repo, "--title", draft.title, "--body-file", "-"], draft.body)).trim().split("\n").pop() ?? "";
	const number = Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
	if (!Number.isSafeInteger(number) || number < 1) throw new Error("No se pudo confirmar el issue creado; revisalo en GitHub antes de reintentar");
	return readIssue(g, root, repo, number);
}

/** Un PR de esta rama del repo; undefined si es de un fork que usa el mismo nombre de rama, que no es nuestro. */
function pullOf(value: unknown, repo: string, branch: string): PullRequest | undefined {
	const data = object(value);
	if (data.isCrossRepository !== false || data.headRefName !== branch) return undefined;
	const number = data.number, state = data.state;
	if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1 || data.url !== `https://github.com/${repo}/pull/${number}`) throw new Error("PR inválido");
	if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new Error("Estado de PR inválido");
	if (typeof data.headRefOid !== "string") throw new Error("PR sin HEAD");
	return { number, url: data.url, state, isDraft: data.isDraft === true, head: branch, headSha: data.headRefOid };
}
/** El PR abierto de la rama, si hay uno: así un corte no abre un segundo PR. Los de forks con la misma rama no cuentan. */
export async function findPullRequest(g: GitHub, root: string, repo: string, branch: string): Promise<PullRequest | undefined> {
	const raw = json(await gh(g, root, ["pr", "list", "--repo", repo, "--head", branch, "--state", "all", "--limit", "100", "--json", "number,url,state,isDraft,headRefName,headRefOid,isCrossRepository"]));
	if (!Array.isArray(raw)) throw new Error("Lista de PRs inválida");
	const pulls = raw.flatMap((value) => pullOf(value, repo, branch) ?? []);
	return pulls.find((pr) => pr.state === "OPEN") ?? pulls.find((pr) => pr.state === "MERGED");
}
export async function createDraftPullRequest(g: GitHub, root: string, repo: string, pr: { branch: string; title: string; body: string }): Promise<PullRequest> {
	try {
		await gh(g, root, ["pr", "create", "--repo", repo, "--draft", "--base", "main", "--head", pr.branch, "--title", pr.title, "--body-file", "-"], pr.body);
	} catch (error) {
		// Puede haber llegado igual: se busca antes de decir que falló.
		const found = await findPullRequest(g, root, repo, pr.branch).catch(() => undefined);
		if (found?.state === "OPEN") return found;
		throw error;
	}
	const created = await findPullRequest(g, root, repo, pr.branch);
	if (created?.state !== "OPEN") throw new Error("No se pudo confirmar el PR creado; buscalo por la rama antes de reintentar");
	return created;
}
