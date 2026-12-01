import { boundedResponseText } from "../client/response-body.ts";
import { processRunner, type Runner } from "../core/exec.ts";
import { feedbackReport } from "./signal.ts";

const OWNER = "chichex";
const NAME = "omi-code";
export const FEEDBACK_REPO = `${OWNER}/${NAME}`;
const REPO_ID = "R_kgDOVklDQA";
const API = "https://api.github.com";
const ISSUE_ENDPOINT = `${API}/repos/${FEEDBACK_REPO}/issues`;
const ISSUE_URL_PREFIX = `https://github.com/${FEEDBACK_REPO}/issues/`;
const PREFLIGHT = `query {
	viewer { id login }
	repository(owner: "${OWNER}", name: "${NAME}") { id nameWithOwner visibility hasIssuesEnabled isArchived }
}`;
const GH_ENV = { GH_HOST: "github.com", GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", GH_DEBUG: "", GIT_TERMINAL_PROMPT: "0" };
const deadline = (signal: AbortSignal) => AbortSignal.any([signal, AbortSignal.timeout(8000)]);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const failed = () => new Error("No se pudo verificar o confirmar el feedback en GitHub.");

export interface FeedbackAccount { readonly id: string; readonly login: string }
export interface FeedbackGitHub {
	inspect(signal: AbortSignal): Promise<FeedbackAccount>;
	publish(category: unknown, account: FeedbackAccount, signal: AbortSignal): Promise<string>;
}

async function readToken(runner: Runner, cwd: string, signal: AbortSignal): Promise<string> {
	signal.throwIfAborted();
	const { code, stdout } = await runner.run("gh", ["auth", "token", "--hostname", "github.com"], { cwd, signal, env: GH_ENV, maxOutputBytes: 4096 });
	const token = stdout.trim();
	if (code !== 0 || !/^[A-Za-z0-9_]{20,255}$/.test(token)) throw failed();
	return token;
}

async function request(send: typeof fetch, token: string, kind: "preflight" | "issue", body: object, signal: AbortSignal): Promise<Record<string, unknown>> {
	const preflight = kind === "preflight";
	signal.throwIfAborted();
	const response = await send(preflight ? `${API}/graphql` : ISSUE_ENDPOINT, { method: "POST", redirect: "error", signal,
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "OMI-Code-Feedback", "X-GitHub-Next-Global-ID": "1" },
		body: JSON.stringify(body),
	});
	if (response.status !== (preflight ? 200 : 201) || response.redirected) { await response.body?.cancel(); throw failed(); }
	const payload: unknown = JSON.parse(await boundedResponseText(response, 64 * 1024));
	signal.throwIfAborted();
	if (!record(payload)) throw failed();
	return payload;
}

async function preflightAccount(send: typeof fetch, token: string, signal: AbortSignal): Promise<FeedbackAccount> {
	const result = await request(send, token, "preflight", { query: PREFLIGHT }, signal);
	if ("errors" in result || !record(result.data)) throw failed();
	return verifiedAccount(result.data);
}

function verifiedAccount({ viewer, repository }: Record<string, unknown>): FeedbackAccount {
	if (!record(repository) || repository.id !== REPO_ID || repository.nameWithOwner !== FEEDBACK_REPO || repository.visibility !== "PUBLIC" || repository.hasIssuesEnabled !== true || repository.isArchived !== false) throw failed();
	if (!record(viewer) || typeof viewer.id !== "string" || !/^[A-Za-z0-9_+=/-]{1,128}$/.test(viewer.id) ||
		typeof viewer.login !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(viewer.login)) throw failed();
	return { id: viewer.id, login: viewer.login };
}

export function feedbackGitHub(agentDir: string, deps: { runner?: Runner; fetch?: typeof fetch } = {}): FeedbackGitHub {
	const runner = deps.runner ?? processRunner;
	const send = deps.fetch ?? fetch;
	return {
		async inspect(parent) {
			const signal = deadline(parent);
			try {
				const token = await readToken(runner, agentDir, signal);
				return await preflightAccount(send, token, signal);
			} catch { throw failed(); }
		},
		async publish(category, account, parent) {
			const signal = deadline(parent);
			const report = feedbackReport(category);
			if (!report) throw failed();
			try {
				// La misma credencial autoriza ambas llamadas. Se verifica el ID, pero se escribe
				// a la ruta oficial sin redirects: escribir por ID seguiría un repo recién transferido.
				const token = await readToken(runner, agentDir, signal);
				const actor = await preflightAccount(send, token, signal);
				if (actor.id !== account.id || actor.login !== account.login) throw failed();
				const { html_url: url } = await request(send, token, "issue", report, signal);
				if (typeof url !== "string" || !url.startsWith(ISSUE_URL_PREFIX) || !/^[1-9]\d{0,11}$/.test(url.slice(ISSUE_URL_PREFIX.length))) throw failed();
				return url;
			} catch { throw failed(); } // Nunca usar el error crudo ni reintentar una mutación ambigua.
		},
	};
}
