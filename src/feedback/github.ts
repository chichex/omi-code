import { boundedResponseText } from "../client/response-body.ts";
import { processRunner, type Runner } from "../core/exec.ts";
import { feedbackReport } from "./signal.ts";

export const FEEDBACK_REPO = "chichex/omi-code";
const REPO_ID = "R_kgDOVklDQA";
const ENDPOINT = "https://api.github.com/graphql";
const PREFLIGHT = `query {
	viewer { id login }
	repository(owner: "chichex", name: "omi-code") { id nameWithOwner visibility hasIssuesEnabled isArchived }
}`;
const CREATE_ISSUE = `mutation ($input: CreateIssueInput!) { createIssue(input: $input) { issue { url } } }`;
const ISSUE_URL = /^https:\/\/github\.com\/chichex\/omi-code\/issues\/[1-9]\d{0,11}$/;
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

async function graphql(send: typeof fetch, token: string, query: string, variables: object | undefined, signal: AbortSignal): Promise<Record<string, unknown>> {
	signal.throwIfAborted();
	const response = await send(ENDPOINT, { method: "POST", redirect: "error", signal,
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json", "User-Agent": "OMI-Code-Feedback" },
		body: JSON.stringify({ query, variables }),
	});
	if (!response.ok || response.redirected) { await response.body?.cancel(); throw failed(); }
	const payload: unknown = JSON.parse(await boundedResponseText(response, 64 * 1024));
	signal.throwIfAborted();
	if (!record(payload) || "errors" in payload || !record(payload.data)) throw failed();
	return payload.data;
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
				return verifiedAccount(await graphql(send, token, PREFLIGHT, undefined, signal));
			} catch { throw failed(); }
		},
		async publish(category, account, parent) {
			const signal = deadline(parent);
			const report = feedbackReport(category);
			if (!report) throw failed();
			try {
				// El mismo token autoriza ambas llamadas. Ni gh ni el cwd resuelven el repo del POST.
				const token = await readToken(runner, agentDir, signal);
				const actor = verifiedAccount(await graphql(send, token, PREFLIGHT, undefined, signal));
				if (actor.id !== account.id || actor.login !== account.login) throw failed();
				const { createIssue } = await graphql(send, token, CREATE_ISSUE, { input: { repositoryId: REPO_ID, ...report } }, signal);
				const url = record(createIssue) && record(createIssue.issue) ? createIssue.issue.url : undefined;
				if (typeof url !== "string" || !ISSUE_URL.test(url)) throw failed();
				return url;
			} catch { throw failed(); } // Nunca usar el error crudo ni reintentar una mutación ambigua.
		},
	};
}
