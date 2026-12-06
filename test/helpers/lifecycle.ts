// Fixtures del lifecycle post-PR: perillas aceptadas en una KB en memoria y un GitHub falso por `gh api`.
// Nada sale de la máquina: GitHub responde desde memoria y la KB es la de mock-kb.
import { execFileSync } from "node:child_process";
import { defaultLifecycleConfig, defaultLifecycleTarget, renderLifecycleBlock, type LifecycleConfig } from "../../src/harness/lifecycle-config.ts";
import { acceptLifecycle } from "../../src/harness/lifecycle-kb.ts";
import { lifecycleTrustDir, readLifecycleTrust, type LifecycleKey } from "../../src/harness/lifecycle-trust.ts";
import type { MemoryKb } from "./mock-kb.ts";

export const AT = "2026-01-01T00:00:00Z";
/** Review por GitHub con ada, Land ask y Ship por release v0.2.0 (o el que pida el test). */
export function lifecycleConfig(repo: string, change: (block: LifecycleConfig) => void = () => {}): LifecycleConfig {
	const block = defaultLifecycleConfig(repo, "main");
	block.review.provider = { kind: "github", reviewers: ["ada"] };
	const target = defaultLifecycleTarget({ id: "release", timeoutSeconds: 60, provider: { kind: "gha", workflow: "release.yml", ref: "main", mode: "observe", contract: "github-release" }, evidence: { kind: "github-release", assets: ["app-linux-x64.tar.gz"], checksumsAsset: "checksums.txt" } });
	if (!("target" in target)) throw new Error(target.reason);
	block.ship = { status: "configured", targets: [target.target] };
	change(block); return block;
}
/** Guarda las perillas en la KB y la aceptación local, como lo haría Guardar de /omi-foundations. Si ya hay una
 * aceptación, la reemplaza sobre su revisión vigente, como una persona que vuelve a aceptar. */
export async function acceptLifecycleConfig(kb: MemoryKb, home: string, cwd: string, block: LifecycleConfig): Promise<LifecycleKey> {
	const key: LifecycleKey = { kbUrl: kb.url, product: block.repo.split("/")[1]!, repo: block.repo }, trustDir = lifecycleTrustDir(home);
	if (!kb.access.includes(key.product)) kb.access.push(key.product);
	kb.perillas(key.product, `# Perillas de ${key.product}\n\n${renderLifecycleBlock(block)}\n`);
	const trust = await readLifecycleTrust(trustDir, key);
	if (trust.kind === "invalid") throw new Error("Registro de aceptación inválido en el fixture");
	const expectedRevision = trust.kind === "valid" ? trust.record.revision : undefined;
	const pin = await acceptLifecycle(kb, key, cwd, { trustDir, expectedRevision, now: () => AT, signal: AbortSignal.timeout(5000), confirm: async () => true });
	if (!pin) throw new Error("No se aceptó el lifecycle del fixture");
	return key;
}
export interface FakePull { number: number; branch: string; draft: boolean; merged: boolean; mergeSha: string | null; head: () => string; base: string }
export interface FakeGitHub {
	pull: FakePull;
	/** Comentarios inline del PR; por defecto los escribe ada, la revisora del fixture. */
	inline: { id: number; body: string; commit_id: string; path: string; line: number; login?: string }[]; reviews: { id: number; login: string; state: string; commit_id: string; body: string }[];
	/** Comentarios del PR (`issues/<n>/comments`) con su autor. Los que OMI publica (`notes`) también aparecen acá,
	 * como del autor del PR: OMI comenta con la cuenta de `gh`, la misma que abrió el PR. */
	comments: { id: number; login: string; body: string }[];
	/** Check-runs del HEAD. Sin `status`, completed; en curso (`in_progress`), `conclusion` va en null. */
	checks: { id: number; name: string; app: number; conclusion: string | null; status?: string }[]; mutations: string[][]; reads: string[];
	/** Lo que GitHub dice de la mergeability del PR; por defecto true y clean. Ej.: null y unknown mientras la calcula. */
	mergeable: boolean | null; mergeableState: string;
	/** Efectos que no ocurren (la respuesta se pierde antes de aplicarse): el merge o el paso a listo. */
	drop: { merge: boolean; ready: boolean };
	/** Comentarios que OMI publicó en el PR (#115: lo que decidió sola). */
	notes: string[];
	/** Issues del repo. Los que OMI abre con `gh issue create` (#115: el arreglo de un fix-forward) son del autor del PR,
	 * la cuenta de `gh`; un test puede sembrar otros, con su autor. */
	issues: { title: string; body: string; url: string; login?: string }[];
	/** Corre justo después de que `gh issue create` abre el issue: por ejemplo, para que falle la escritura del estado. */
	afterIssue: (() => void) | undefined;
	/** SHA que GitHub informa al mergear; por defecto ffff…, que no existe en el checkout. */
	mergeAs: string | undefined;
	/** Permiso en el repo de cada login (`collaborators/<login>/permission`); el que no está, `write`. */
	permissions: Record<string, string>;
	/** La punta de `main` (`branches/main`) cuando avanzó: otro PR se mergeó. Sin valor, es `pull.base`. Como en GitHub,
	 * mover main no cambia `pull.base`; el próximo push al PR sí la fija en esta punta. Ej.: `gh.main = "a".repeat(40)`. */
	main: string | undefined;
	/** `required_status_checks.strict` de la protección de main: el PR tiene que incluir su punta. Por defecto false. */
	strict: boolean;
	/** Lecturas del PR que, tras un push con main movido, todavía informan la base anterior: GitHub la pone al día después.
	 * Por defecto 0 (al día enseguida). Ej.: 2 → las dos primeras lecturas del HEAD nuevo traen la base vieja. */
	baseLag: number;
	/** `hang`: esa llamada a `gh` nunca responde; sólo la corta el abort de su signal. */
	handle: (args: string[], input: string | undefined) => { code?: number; stdout: string; hang?: true } | undefined;
}
const json = (body: unknown, status = 200) => ({ code: status === 200 ? 0 : 1, stdout: `HTTP/2.0 ${status} Status\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}` });
/** GitHub de un repo con un PR: GETs acotados con --include, ready, merge PUT y nada más. */
export function fakeGitHub(repo: string, root: string, pull: Omit<FakePull, "head" | "base"> & { head?: () => string }): FakeGitHub {
	const base = execFileSync("git", ["rev-parse", "main"], { cwd: root, encoding: "utf8" }).trim();
	const head = pull.head ?? (() => execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim());
	const gh: FakeGitHub = { pull: { ...pull, head, base }, inline: [], reviews: [], comments: [], checks: [{ id: 1001, name: "cierre", app: 15368, conclusion: "success" }], mergeable: true, mergeableState: "clean", mutations: [], reads: [], drop: { merge: false, ready: false }, notes: [], issues: [], afterIssue: undefined, mergeAs: undefined, permissions: {}, main: undefined, strict: false, baseLag: 0, handle: () => undefined };
	// GitHub fija `pull.base.sha` con cada push al PR: un HEAD nuevo toma la punta de main de ese momento (tras `baseLag` lecturas).
	let seenHead: string | undefined, pendingBase: string | undefined;
	const sync = () => {
		const now = gh.pull.head(); if (seenHead !== undefined && now !== seenHead && gh.main) pendingBase = gh.main; seenHead = now;
		if (pendingBase !== undefined) { if (gh.baseLag > 0) gh.baseLag--; else { gh.pull.base = pendingBase; pendingBase = undefined; } }
		return now;
	};
	const pr = () => { const headSha = sync(); return { number: gh.pull.number, state: gh.pull.merged ? "closed" : "open", draft: gh.pull.draft, merged: gh.pull.merged, merge_commit_sha: gh.pull.mergeSha, merged_at: gh.pull.merged ? AT : null, mergeable: gh.mergeable, mergeable_state: gh.mergeableState, user: { login: "author" },
		head: { sha: headSha, ref: gh.pull.branch, repo: { full_name: repo } }, base: { sha: gh.pull.base, ref: "main", repo: { full_name: repo } } }; };
	gh.handle = (args, input) => {
		if (args[0] === "issue" && args[1] === "create" && args[args.indexOf("--repo") + 1] === repo) {
			gh.mutations.push(args); const url = `https://github.com/${repo}/issues/${100 + gh.issues.length}`;
			gh.issues.push({ title: args[args.indexOf("--title") + 1] ?? "", body: input ?? "", url }); gh.afterIssue?.(); return { stdout: `${url}\n` };
		}
		if (args[0] === "pr" && args[1] === "ready") { gh.mutations.push(args); if (gh.drop.ready) throw new Error("respuesta perdida"); gh.pull.draft = false; return { stdout: "" }; }
		if (args[0] !== "api" || !args.includes("--hostname")) return undefined;
		const method = args[args.indexOf("--method") + 1];
		const endpoint = args.find(a => a.startsWith("repos/")) ?? (args.at(-1) === "user" ? "user" : "");
		if (method !== "GET") {
			gh.mutations.push(args);
			if (method === "POST" && endpoint === `repos/${repo}/issues/${gh.pull.number}/comments`) {
				const body = String(JSON.parse(input ?? "{}").body), id = 9000 + gh.notes.length + 1;
				gh.notes.push(body); gh.comments.push({ id, login: "author", body }); return { stdout: JSON.stringify({ id }) };
			}
			if (method === "PUT" && endpoint === `repos/${repo}/pulls/${gh.pull.number}/merge`) { if (gh.drop.merge) throw new Error("respuesta perdida"); gh.pull.merged = true; gh.pull.mergeSha = gh.mergeAs ?? "f".repeat(40); return { stdout: JSON.stringify({ merged: true, sha: gh.pull.mergeSha, message: "merged" }) }; }
			return { code: 1, stdout: "" };
		}
		gh.reads.push(endpoint);
		const path = new URL(`https://api.github.com/${endpoint}`).pathname.replace(/^\//, "");
		const prefix = `repos/${repo}`, number = gh.pull.number;
		// La cuenta de `gh`: la del autor del PR, la misma con la que OMI comenta.
		if (path === "user") return json({ login: "author" });
		if (path === prefix) return json({ full_name: repo, default_branch: "main", allow_squash_merge: true, allow_merge_commit: true, allow_rebase_merge: true, permissions: { push: true, admin: false } });
		if (path === `${prefix}/pulls/${number}`) return json(pr());
		if (path === `${prefix}/pulls/${number}/reviews`) return json(gh.reviews.map(r => ({ id: r.id, user: { login: r.login }, state: r.state, commit_id: r.commit_id, submitted_at: AT, body: r.body })));
		if (path === `${prefix}/pulls/${number}/comments`) return json(gh.inline.map(({ login, ...c }) => ({ ...c, user: { login: login ?? "ada" }, created_at: AT, updated_at: AT })));
		// La lista de issues del repo, sin filtrar: OMI tiene que mirar el autor aunque pida `creator`.
		if (path === `${prefix}/issues`) return json(gh.issues.map((issue, i) => ({ id: 5000 + i, number: Number(issue.url.split("/").at(-1)), html_url: issue.url, state: "open", body: issue.body, user: { login: issue.login ?? "author" } })));
		if (path === `${prefix}/issues/${number}/comments`) return json(gh.comments.map(c => ({ id: c.id, user: { login: c.login }, body: c.body, created_at: AT, updated_at: AT })));
		if (path.endsWith("/statuses") || path === `${prefix}/rules/branches/main`) return json([]);
		if (path.endsWith("/check-runs")) return json({ total_count: gh.checks.length, check_runs: gh.checks.map(c => ({ id: c.id, name: c.name, head_sha: gh.pull.head(), status: c.status ?? "completed", conclusion: c.conclusion, app: { id: c.app } })) });
		if (path === `${prefix}/branches/main/protection`) return json({ url: `https://api.github.com/${prefix}/branches/main/protection`, required_status_checks: { strict: gh.strict, checks: [{ context: "cierre", app_id: 15368 }], contexts: ["cierre"] }, required_pull_request_reviews: { required_approving_review_count: 1 } });
		if (path === `${prefix}/branches/main`) return json({ name: "main", protected: true, commit: { sha: gh.main ?? gh.pull.base } });
		if (path.startsWith(`${prefix}/collaborators/`)) { const login = decodeURIComponent(path.split("/")[4] ?? ""); return json({ user: { login }, permission: gh.permissions[login] ?? "write" }); }
		// El PR sale de `base` (el main del checkout): comparado con cualquier otra punta, está atrás. Ej.: main avanzó → behind_by 1.
		if (path.startsWith(`${prefix}/compare/`)) return json(path.split("/compare/")[1]?.split("...")[0] === base ? { status: "ahead", ahead_by: 1, behind_by: 0 } : { status: "diverged", ahead_by: 1, behind_by: 1 });
		return json({ message: "Not Found" }, 404);
	};
	return gh;
}
