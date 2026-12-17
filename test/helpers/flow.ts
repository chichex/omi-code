// Frontera de OMI Flow para tests: Git real (origin es un repo bare local detrás de la URL de GitHub), `gh` falso en memoria
// (issues, PRs, comentarios, permisos, hilos y el GraphQL que los cierra) y un Pi falso que registra tools, comandos, eventos y
// lo que se le manda al modelo, con un `streamSimple` falso que contesta lo que pide cada test. Nunca red ni modelo.
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component, ProgramStatus } from "@earendil-works/pi-tui";
import { processRunner, type Runner } from "../../src/core/exec.ts";
import { CI_POLICY, type CiPolicy } from "../../src/flow/ci-wait.ts";
import { INTAKE_CALLS } from "../../src/flow/disambiguation.ts";
import { readFlowState } from "../../src/flow/state.ts";
import type { ProfileCatalog } from "../../src/profiles/catalog.ts";
import { flowExtension } from "../../src/tui/flow/extension.ts";
import { FLOW_EVENT, flowView, type FlowView } from "../../src/tui/flow/event.ts";
import type { LensPolicy } from "../../src/tui/flow/lens-call.ts";
import { FlowWorkspaceLink } from "../../src/tui/flow/workspace.ts";
import { tempDir, testIo } from "./io.ts";
import { emitLikePi } from "./pi-events.ts";

export const REPO = "test/repo";
const URL = `https://github.com/${REPO}.git`;
/** Pasa si value.txt dice 2: el pedido de los tests. Antes de tocar código, en rojo. */
export const GATE = `node -e "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='2'?0:1)"`;
export const flowFile = (implementation: Record<string, unknown> = {}, pr: Record<string, unknown> = { auto: true }, extra: unknown[] = []) =>
	({ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { auto: true, gates: [GATE], ...implementation } }, { id: "pr", settings: pr }, ...extra] });
/** Un check run del statusCheckRollup de GitHub. Sin conclusión, sigue en curso. */
export const check = (name: string, conclusion?: string, startedAt = "2026-12-09T12:00:00Z", detailsUrl?: string) =>
	({ __typename: "CheckRun", name, workflowName: "CI", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion: conclusion ?? "", startedAt, detailsUrl });

/** Alguien editó el cuerpo del issue: queda como la edición más nueva. */
export const editedBy = (world: FlowWorld, number: number, login: string): void => { world.editors.set(number, [login, ...(world.editors.get(number) ?? [])]); };

/** Un modelo falso: lo que `ctx.model` y el registro devuelven. */
export const MODEL = { provider: "fake", id: "orquestador", api: "openai-completions", reasoning: false, maxTokens: 4096, contextWindow: 100000 };
/** Un comentario de GitHub. kind: general del PR (`pr`), del issue (`issue`), en una línea del diff (`line`, con `path`, `line` y, si
 * es una respuesta, `root`) o el cuerpo de una review (`review`). `number` es el del PR o del issue donde está. */
/** `at`: cuándo se escribió; sin esto, GitHub lo informa como recién escrito. `bot`: lo escribió una app (`user.type` es `Bot`), como Claude Review. */
export interface GhComment { id: number; kind: "issue" | "pr" | "line" | "review"; number: number; login: string; body: string; path?: string; line?: number; root?: number; resolved?: boolean; at?: string; bot?: true }
/** Lo que recibe el lente falso (o el verificador, que es `verificador`) en cada llamada. `attempt` cuenta las llamadas de ese lente,
 * una por vuelta con tools. `messages`: la conversación hasta ahora (el pedido, lo que pidió y lo que le devolvieron las tools). */
export interface LensCall { lens: string; system: string; user: string; attempt: number; model: unknown; tools: unknown; options: unknown; messages: { role: string; content: unknown; toolName?: string; isError?: boolean }[] }
/** Un lente que no contesta nunca: el plazo lo corta. */
export const HANG = Symbol("hang");
/** Una vuelta en que el lente pide tools en vez de contestar (#150). */
export interface ToolUse { toolUse: { name: string; arguments: Record<string, unknown> }[] }
export const useTools = (...calls: ToolUse["toolUse"]): ToolUse => ({ toolUse: calls });
/** Una respuesta que el modelo dejó a medias por el tope de tokens (stopReason `length`). */
export interface Cut { cut: string }
export const cutAt = (text: string): Cut => ({ cut: text });
/** El texto que le devolvió una tool al lente en esta llamada, en orden. */
export const toolTexts = (call: LensCall): string[] => call.messages.filter((m) => m.role === "toolResult").map((m) => (m.content as { text: string }[]).map((part) => part.text).join("\n"));

export interface Pull { number: number; head: string; title: string; body: string; state: "OPEN" | "MERGED" | "CLOSED"; isDraft?: boolean; merge?: string; mergeable?: "CONFLICTING" | "MERGEABLE" | "UNKNOWN" }
/** Lo que recibió `gh workflow run` (#174): el workflow, la rama y los inputs (`-f clave=valor`). */
export interface Dispatch { workflow: string; repo: string; ref: string; inputs: Record<string, string> }
/** Un run de un workflow en GitHub. `conclusion` es lo que informa una vez `completed`. `waits`: cuántas lecturas (`gh run view`) lo ven todavía en curso antes de terminar; sin esto, no
 * termina nunca. `hidden`: cuántas veces `gh run list` no lo muestra todavía. `artifact`: lo que baja `gh run download` con ese nombre (un objeto, o el texto tal cual). */
export interface WorkflowRunFake { id: number; title: string; createdAt: string; status: "in_progress" | "completed"; conclusion: string; attempt: number; waits?: number; hidden?: number; artifact?: { name: string; review: unknown } }
/** checks: el statusCheckRollup del HEAD en cada lectura del PR. refuse: el PUT del merge falla con ese stderr, como una
 * rama protegida. onMerge: corre después de que el PUT mergeó, antes de responder (un corte entre el merge y el guardado).
 * onCreate: corre antes de crear el PR. onNow: corre cada vez que la sesión pide la hora, que es adentro de cada guardado. */
export interface FlowWorld {
	issues: Map<number, { title: string; body: string; closed?: true }>; pulls: Pull[]; calls: string[][];
	checks: (pull: Pull) => unknown[]; refuse?: string; onMerge?: (pull: Pull) => void | Promise<void>; onCreate?: () => void | Promise<void>; onNow?: () => void;
	onRerun?: (id: number) => void | Promise<void>;
	/** Respuesta de `run view` para confirmar el commit antes de un rerun de CI, no para los lentes. */
	ciRun?: (id: number, headSha: string) => unknown;
	/** Los comentarios de GitHub, de las personas y de OMI (que publica con el login `me`). */
	comments: GhComment[]; me: string;
	/** El permiso de cada login en el repo; sin entrada, GitHub responde 404 (una app, o alguien que no existe). */
	permissions: Map<string, string>;
	/** Lo que contesta cada lente (texto, un Error, o HANG); sin esto, el lente falla. `lensCalls` las anota todas. */
	lens?: (call: LensCall) => string | Error | typeof HANG | ToolUse | Cut | Promise<string | Error | typeof HANG | ToolUse | Cut>; lensCalls: LensCall[];
	/** Lo mismo para las llamadas de `disambiguation` y `triage` (Fase 4): `call.lens` es `exploración`, `inferencias` o `triage`. Sin esto, un pedido claro: una
	 * exploración sin nada, ninguna inferencia y «sin plan». `intakeCalls` las anota todas, aparte de las de los lentes. */
	intake?: FlowWorld["lens"]; intakeCalls: LensCall[];
	/** Quién editó el cuerpo de cada issue, de la edición más nueva a la más vieja (`userContentEdits` de GraphQL). Lo que OMI edita queda a nombre de `me`: `editedBy` suma uno de una persona. */
	editors: Map<number, string[]>;
	/** El cuerpo más largo que GitHub acepta al editar un issue (#177): con más, `gh issue edit` falla como el verdadero («Body is too long»). Sin esto, no hay tope. */
	maxBody?: number;
	/** GitHub no dice quién es la cuenta que usa `gh` (el token de una app, o `GET /user` que falla): `viewer` devuelve undefined (#177). */
	noViewer?: boolean;
	/** Corre después de publicar un comentario; si devuelve un texto, `gh` falla con él, como un corte entre publicar y guardar. */
	afterPost?: (comment: GhComment) => string | void; onCall?: (args: string[]) => void | Promise<void>;
	/** Devuelve stderr para fallar antes de ejecutar el comando de GitHub. */
	failCall?: (args: string[]) => string | void;
	/** La hora que ve el flujo (`session.now`: `createdAt`, `updatedAt` y la lectura de comentarios de `plan`), en ms desde la época (#180). Sin esto, la real. */
	clock?: () => number;
	/** `gh` publica el comentario pero no imprime su link (#180): quien publica no puede reconocerlo por ahí. Con `true`, el comentario queda publicado y `gh` no imprime nada. */
	noLink?: (comment: GhComment) => boolean;
	/** Corre antes de cada comando de `git` (menos `get-url`); una promesa que no se cumple deja a Git colgado, sin mirar la señal. */
	onGit?: (args: string[]) => void | Promise<void>;
	/** Perfiles de modelos y los modelos que existen en esta máquina ("proveedor/id"). */
	catalog: ProfileCatalog; models: Map<string, unknown>;
	/** El HEAD que GitHub informa de un PR, dado el de la rama: así se simula que todavía no muestra un push. */
	headOf?: (sha: string) => string;
	/** Los lentes de workflow de `pr` (#174): cada disparo, los runs que hay y qué hace GitHub al recibir uno (`onDispatch` suma los runs que el test quiera; sin esto, no aparece ninguno). */
	dispatches: Dispatch[]; runs: WorkflowRunFake[]; onDispatch?: (dispatch: Dispatch) => void | Promise<void>;
}

/** Lo que contesta un pedido claro a cada llamada de `disambiguation` y `triage`. */
const CLEAR_REQUEST: Record<string, string> = {
	[INTAKE_CALLS.explore]: "No hay nada que explorar en este repo de prueba: el pedido toca value.txt.",
	[INTAKE_CALLS.infer]: JSON.stringify({ inferences: [] }),
	[INTAKE_CALLS.triage]: JSON.stringify({ plan: false, reason: "es un cambio chico y acotado" }),
};

/** Un `streamSimple` falso: contesta lo que diga `world.lens` (o `world.intake`, para las llamadas de `disambiguation` y `triage`). */
function lensStream(world: FlowWorld, model: unknown, context: { systemPrompt?: string; messages: LensCall["messages"]; tools?: unknown }, options: unknown): ReturnType<typeof createAssistantMessageEventStream> {
	const stream = createAssistantMessageEventStream();
	const system = context.systemPrompt ?? "", content = context.messages[0]?.content, user = typeof content === "string" ? content : JSON.stringify(content);
	const intake = new RegExp(`^OMI Flow · (${Object.values(INTAKE_CALLS).join("|")})\\b`).exec(system)?.[1], calls = intake ? world.intakeCalls : world.lensCalls;
	const who = /lente «([a-z_]+)»|verificador «([a-z_]+)»|planificador «([a-z_]+)»/.exec(system), lens = intake ?? who?.[1] ?? who?.[2] ?? who?.[3] ?? "?", attempt = calls.filter((call) => call.lens === lens).length + 1;
	const call: LensCall = { lens, system, user, attempt, model, tools: context.tools, options, messages: [...context.messages] };
	calls.push(call);
	const message = (parts: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", error?: string): AssistantMessage => ({
		role: "assistant", content: parts, api: "openai-completions", provider: "fake", model: "orquestador", stopReason, ...(error ? { errorMessage: error } : {}), timestamp: Date.now(),
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	});
	void (async () => {
		const reply = intake ? await (world.intake ?? (() => CLEAR_REQUEST[intake]!))(call) : world.lens ? await world.lens(call) : new Error("sin lente falso");
		if (reply === HANG) return;
		if (reply instanceof Error) stream.push({ type: "error", reason: "error", error: message([{ type: "text", text: "" }], "error", reply.message) });
		else if (typeof reply === "string") stream.push({ type: "done", reason: "stop", message: message([{ type: "text", text: reply }]) });
		else if ("cut" in reply) stream.push({ type: "done", reason: "length", message: message([{ type: "text", text: reply.cut }], "length") });
		else stream.push({ type: "done", reason: "toolUse", message: message(reply.toolUse.map((use, index) => ({ type: "toolCall" as const, id: `t${call.attempt}-${index}`, name: use.name, arguments: use.arguments as never })), "toolUse") });
	})();
	return stream;
}

/** model: el del chat (`ctx.model`), con el que revisan los lentes sin fila propia. lens: plazo y reintentos de un lente, sin esperas. */
export async function flowFixture(t: TestContext, options: { flow?: unknown; dirty?: Record<string, string>; ci?: Partial<CiPolicy>; model?: unknown; lens?: Partial<LensPolicy> } = {}): Promise<Fixture> {
	const home = await realpath(await tempDir(t)), bare = join(home, "origin.git"), root = join(home, "repo");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	await mkdir(bare); git(bare, "init", "--bare", "-b", "main"); await mkdir(root);
	git(root, "init", "-b", "main"); git(root, "config", "user.email", "test@example.test"); git(root, "config", "user.name", "Test"); git(root, "config", "commit.gpgsign", "false");
	git(root, "remote", "add", "origin", URL); git(root, "config", `url.${bare}.insteadOf`, URL);
	await writeFile(join(root, "value.txt"), "1\n");
	if (options.flow !== undefined) { await mkdir(join(root, ".omi")); await writeFile(join(root, ".omi/flow.json"), JSON.stringify(options.flow, null, 2)); }
	git(root, "add", "."); git(root, "commit", "-q", "-m", "chore: inicial"); git(root, "push", "-q", "origin", "main");
	for (const [path, content] of Object.entries(options.dirty ?? {})) await writeFile(join(root, path), content);
	const world: FlowWorld = {
		issues: new Map([[42, { title: "Que value valga 2", body: "El valor tiene que ser 2." }]]), pulls: [], calls: [], checks: () => [check("tests", "SUCCESS")],
		comments: [], me: "omi-user", permissions: new Map([["omi-user", "admin"]]), lensCalls: [], intakeCalls: [], editors: new Map(), catalog: { version: 1, defaultProfile: null, profiles: [] }, models: new Map(),
		dispatches: [], runs: [],
	};
	const lens: LensPolicy = { timeoutMs: 2000, attempts: 3, delayMs: 0, ...options.lens };
	// Reloj falso: esperar el CI no tarda nada y el plazo se mide igual.
	let clock = 0;
	const ci: CiPolicy = { ...CI_POLICY, now: () => clock, sleep: async (milliseconds, signal) => { signal.throwIfAborted(); clock += milliseconds; await new Promise((resolve) => setImmediate(resolve)); }, ...options.ci };
	const runner: Runner = { async run(command, args, opts) {
		if (command === "git" && args.includes("get-url")) return { code: 0, stdout: `${URL}\n`, stderr: "" };
		if (command !== "gh") { if (command === "git") await world.onGit?.(args); return processRunner.run(command, args, opts); }
		world.calls.push(args);
		await world.onCall?.(args);
		const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
		const failure = world.failCall?.(args);
		if (failure) return fail(failure);
		const out = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
		const issueJson = (n: number) => { const issue = world.issues.get(n); return issue && { number: n, title: issue.title, body: issue.body, url: `https://github.com/${REPO}/issues/${n}`, state: issue.closed ? "CLOSED" : "OPEN" }; };
		const pullJson = (p: Pull) => ({ number: p.number, url: `https://github.com/${REPO}/pull/${p.number}`, state: p.state, isDraft: p.isDraft ?? true, headRefName: p.head, headRefOid: ((sha: string) => world.headOf?.(sha) ?? sha)(git(bare, "rev-parse", `refs/heads/${p.head}`)), isCrossRepository: false });
		const pull = (n: number) => world.pulls.find((p) => p.number === n);
		if (args[0] === "repo" && args[1] === "view") return out({ nameWithOwner: REPO, hasIssuesEnabled: true, isFork: false, defaultBranchRef: { name: "main" } });
		if (args[0] === "issue" && args[1] === "view") { const issue = issueJson(Number(args[2])); return issue ? out(issue) : { code: 1, stdout: "", stderr: "no existe" }; }
		// Editar el cuerpo de un issue (la sección de OMI): queda a nombre de quien usa `gh`.
		if (args[0] === "issue" && args[1] === "edit") {
			const issue = world.issues.get(Number(args[2]));
			if (!issue) return { code: 1, stdout: "", stderr: "no existe" };
			if (world.maxBody !== undefined && (opts?.input ?? "").length > world.maxBody) return { code: 1, stdout: "", stderr: "GraphQL: Body is too long (maximum is 65536 characters) (updateIssue)" };
			issue.body = opts?.input ?? ""; editedBy(world, Number(args[2]), world.me);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (args[0] === "issue" && args[1] === "create") {
			const number = Math.max(...world.issues.keys()) + 1;
			world.issues.set(number, { title: args[args.indexOf("--title") + 1]!, body: opts?.input ?? "" });
			return { code: 0, stdout: `https://github.com/${REPO}/issues/${number}\n`, stderr: "" };
		}
		if (args[0] === "pr" && args[1] === "list") return out(world.pulls.filter((p) => p.head === args[args.indexOf("--head") + 1]).map(pullJson));
		if (args[0] === "pr" && args[1] === "create") {
			await world.onCreate?.();
			world.pulls.push({ number: 100 + world.pulls.length, head: args[args.indexOf("--head") + 1]!, title: args[args.indexOf("--title") + 1]!, body: opts?.input ?? "", state: "OPEN" });
			return { code: 0, stdout: `https://github.com/${REPO}/pull/${99 + world.pulls.length}\n`, stderr: "" };
		}
		if (args[0] === "pr" && args[1] === "view") {
			const p = pull(Number(args[2]));
			if (!p) return fail("no existe");
			return out({ ...pullJson(p), mergeable: p.mergeable ?? "UNKNOWN", mergeCommit: p.merge ? { oid: p.merge } : null, mergedAt: p.merge ? "2026-12-09T13:00:00Z" : null, statusCheckRollup: world.checks(p) });
		}
		if (args[0] === "pr" && args[1] === "ready") { const p = pull(Number(args[2])); if (!p) return fail("no existe"); p.isDraft = false; return out(""); }
		// El PUT de merge, como lo hace GitHub: sólo si el HEAD sigue en `sha`, y deja un commit nuevo en main.
		const merge = /^repos\/test\/repo\/pulls\/(\d+)\/merge$/.exec(args[1] ?? "");
		if (args[0] === "api" && merge && args[args.indexOf("--method") + 1] === "PUT") {
			const p = pull(Number(merge[1])), field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
			if (!p) return fail("gh: Not Found (HTTP 404)");
			if (world.refuse) return fail(world.refuse);
			if (p.state !== "OPEN") return fail("gh: Pull Request is not mergeable (HTTP 405)");
			if (p.isDraft !== false) return fail("gh: Pull Request is still a draft (HTTP 405)");
			const head = git(bare, "rev-parse", `refs/heads/${p.head}`);
			if (field("sha") !== head) return fail("gh: Head branch was modified. Review and try the merge again. (HTTP 409)");
			const merged = git(bare, "-c", "user.name=GitHub", "-c", "user.email=noreply@github.test", "commit-tree", `${head}^{tree}`, "-p", "refs/heads/main", "-m", p.title);
			git(bare, "update-ref", "refs/heads/main", merged);
			p.state = "MERGED"; p.merge = merged;
			await world.onMerge?.(p);
			return out({ sha: merged, merged: true, message: "Pull Request successfully merged" });
		}
		// Comentarios (#143): leerlos, publicar, responder en un hilo, cerrarlo y editar el cuerpo del PR.
		const path = args[1] ?? "", listing = args[0] === "api" && args.includes("--slurp");
		const json = (c: GhComment) => ({ id: c.id, body: c.body, user: { login: c.login, type: c.bot ? "Bot" : "User" }, created_at: c.at ?? new Date().toISOString(), ...(c.kind === "line" ? { path: c.path, line: c.line ?? null, original_line: c.line ?? null, in_reply_to_id: c.root ?? null } : { state: "COMMENTED" }) });
		const of = (kinds: GhComment["kind"][], number: string | undefined) => world.comments.filter((c) => kinds.includes(c.kind) && c.number === Number(number));
		const add = (kind: GhComment["kind"], number: number, body: string, more: Partial<GhComment> = {}) => {
			const comment: GhComment = { id: 5000 + world.comments.length, kind, number, login: world.me, body, ...more };
			world.comments.push(comment);
			const error = world.afterPost?.(comment);
			return error ? fail(error) : { code: 0, stdout: world.noLink?.(comment) ? "" : `https://github.com/${REPO}/${kind === "issue" ? "issues" : "pull"}/${number}#issuecomment-${comment.id}\n`, stderr: "" };
		};
		const listed = /^repos\/test\/repo\/(issues|pulls)\/(\d+)\/(comments|reviews)$/.exec(path);
		if (listing && listed) {
			const [, area, number, what] = listed;
			return out([of(area === "issues" ? ["issue", "pr"] : what === "reviews" ? ["review"] : ["line"], number).map(json)]);
		}
		const permission = /^repos\/test\/repo\/collaborators\/([^/]+)\/permission$/.exec(path);
		if (args[0] === "api" && permission) {
			const level = world.permissions.get(permission[1]!);
			return level ? out({ permission: level, role_name: level, user: { login: permission[1] } }) : fail("gh: Not Found (HTTP 404)");
		}
		if (args[0] === "api" && path === "user") return world.noViewer ? fail("gh: Resource not accessible by integration (HTTP 403)") : out({ login: world.me, type: "User" });
		if ((args[0] === "pr" || args[0] === "issue") && args[1] === "comment") return add(args[0] === "pr" ? "pr" : "issue", Number(args[2]), opts?.input ?? "");
		// Editar un comentario general (el de una ronda, que OMI vuelve a mostrar con lo que se agregó).
		const edited = /^repos\/test\/repo\/issues\/comments\/(\d+)$/.exec(path);
		if (args[0] === "api" && edited && args[args.indexOf("--method") + 1] === "PATCH") {
			const target = world.comments.find((c) => c.id === Number(edited[1]) && (c.kind === "pr" || c.kind === "issue"));
			if (!target) return fail("gh: Not Found (HTTP 404)");
			target.body = String((JSON.parse(opts?.input ?? "{}") as { body?: string }).body ?? "");
			return out({ id: target.id, body: target.body });
		}
		const reply = /^repos\/test\/repo\/pulls\/(\d+)\/comments\/(\d+)\/replies$/.exec(path);
		if (args[0] === "api" && reply) {
			const parent = world.comments.find((c) => c.id === Number(reply[2]) && c.kind === "line");
			if (!parent) return fail("gh: Not Found (HTTP 404)");
			if (parent.root) return fail("gh: Validation Failed (HTTP 422)");
			return add("line", Number(reply[1]), String((JSON.parse(opts?.input ?? "{}") as { body?: string }).body ?? ""), { path: parent.path ?? "", root: parent.id, ...(parent.line ? { line: parent.line } : {}) });
		}
		if (args[0] === "api" && path === "graphql") {
			const field = (name: string) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
			const query = field("query");
			// Quién editó el cuerpo del issue, la edición más nueva primero.
			if (query.includes("userContentEdits")) {
				const logins = world.editors.get(Number(field("number"))) ?? [];
				return out({ data: { repository: { issue: { userContentEdits: { nodes: logins.map((login, index) => ({ createdAt: new Date(Date.UTC(2026, 11, 9, 12, 0, 0) - index * 60_000).toISOString(), editor: { login } })) } } } } });
			}
			if (query.includes("resolveReviewThread")) {
				const root = world.comments.find((c) => `T${c.id}` === field("thread"));
				if (!root) return fail("gh: Could not resolve to a node (HTTP 200)");
				root.resolved = true;
				return out({ data: { resolveReviewThread: { thread: { id: `T${root.id}`, isResolved: true } } } });
			}
			const roots = world.comments.filter((c) => c.kind === "line" && !c.root);
			const nodes = roots.map((root) => ({ id: `T${root.id}`, isResolved: root.resolved === true, comments: { nodes: [root, ...world.comments.filter((c) => c.root === root.id)].map((c) => ({ databaseId: c.id })) } }));
			return out({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
		}
		if (args[0] === "pr" && args[1] === "edit") { const p = pull(Number(args[2])); if (!p) return fail("no existe"); p.body = opts?.input ?? ""; return { code: 0, stdout: "", stderr: "" }; }
		if (args[0] === "run" && args[1] === "rerun") {
			if (args[3] !== "--failed" || args[4] !== "--repo" || args[5] !== REPO) return fail("rerun inválido");
			await world.onRerun?.(Number(args[2]));
			return out("");
		}
		// Los workflows de los lentes de `pr` (#174): disparar uno, listar y leer sus runs y bajar su artefacto.
		const flag = (name: string) => args[args.indexOf(name) + 1] ?? "";
		const runJson = (r: WorkflowRunFake) => ({ databaseId: r.id, displayTitle: r.title, createdAt: r.createdAt, status: r.status, conclusion: r.status === "completed" ? r.conclusion : "", attempt: r.attempt });
		if (args[0] === "workflow" && args[1] === "run") {
			// `gh workflow run` acepta el nombre del archivo, el del workflow o su id, no la ruta: con una ruta no encuentra nada, como el verdadero.
			if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(args[2] ?? "")) return fail(`could not find any workflows named ${args[2]}`);
			const inputs: Record<string, string> = {};
			args.forEach((arg, index) => { if (arg === "-f") { const [key, ...value] = (args[index + 1] ?? "").split("="); inputs[key!] = value.join("="); } });
			const dispatch: Dispatch = { workflow: args[2]!, repo: flag("--repo"), ref: flag("--ref"), inputs };
			world.dispatches.push(dispatch);
			await world.onDispatch?.(dispatch);
			return { code: 0, stdout: "", stderr: "" };
		}
		if (args[0] === "run" && args[1] === "list") {
			const shown = world.runs.filter((r) => { if (r.hidden) { r.hidden--; return false; } return true; });
			return out([...shown].reverse().map(runJson));
		}
		if (args[0] === "run" && args[1] === "view") {
			if (flag("--json") === "databaseId,headSha") {
				const p = world.pulls.find((item) => item.state === "OPEN");
				if (!p || flag("--repo") !== REPO) return fail("no existe");
				const databaseId = Number(args[2]), headSha = pullJson(p).headRefOid;
				return out(world.ciRun ? world.ciRun(databaseId, headSha) : { databaseId, headSha });
			}
			const r = world.runs.find((item) => item.id === Number(args[2]));
			if (!r) return fail("no existe");
			if (r.status !== "completed" && r.waits !== undefined && r.waits-- <= 0) r.status = "completed";
			return out(runJson(r));
		}
		if (args[0] === "run" && args[1] === "download") {
			const r = world.runs.find((item) => item.id === Number(args[2]));
			if (!r?.artifact || r.artifact.name !== flag("--name")) return fail("no artifact matches the name");
			await writeFile(join(flag("--dir"), "review.json"), typeof r.artifact.review === "string" ? r.artifact.review : JSON.stringify(r.artifact.review));
			return { code: 0, stdout: "", stderr: "" };
		}
		throw new Error(`gh no previsto: ${args.join(" ")}`);
	} };
	const link = new FlowWorkspaceLink();
	const session: SessionDouble = { entries: [], answers: [], inputs: [] };
	const notes: { message: string; type: string | undefined }[] = [], sent: { customType: string; content: string }[] = [], selects: { title: string; options: string[] }[] = [], flows: (FlowView | undefined)[] = [], statuses: (string | undefined)[] = [];
	const panels: Panel[] = [], userMessages: { content: string; deliverAs: string | undefined }[] = [], prompts: string[] = [];
	const terminal = fakeTerminal();
	// Como withUIPrompt de Pi: cuenta los diálogos y sólo anota el de afuera (su ui_prompt_start). Lo descuenta en un .finally,
	// así que un diálogo que se abre en el mismo tick en que otro se cierra queda anidado y no se anota.
	let depth = 0;
	const prompt = <T>(kind: string, title: string | undefined, run: () => Promise<T>): Promise<T> => {
		if (depth++ === 0) prompts.push(title ? `${kind}: ${title}` : kind);
		return run().finally(() => { depth--; });
	};
	const io = testIo({ homeDir: home, cwd: root });
	const ctx = {
		cwd: root, hasUI: true, mode: "tui", model: options.model ?? MODEL, thinkingLevel: "off",
		sessionManager: { getSessionId: () => "s1", getBranch: () => session.entries, getEntries: () => session.entries, getSessionFile: () => join(home, "s1.jsonl") },
		ui: {
			notify: (message: string, type?: string) => { notes.push({ message, type }); },
			select: (title: string, options: string[]) => prompt("select", title, async () => { selects.push({ title, options }); return session.answers.shift(); }),
			input: (title: string) => prompt("input", title, async () => await session.inputs.shift()), setStatus: (_key: string, text?: string) => { statuses.push(text); },
			// Como Pi: el componente va en lugar del editor hasta que llama a done; dispose al cerrarse.
			// `done(value)`: lo que devuelve el componente al cerrarse, como las preguntas de OMI (askQuestions).
			custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value?: unknown) => void) => Component & { dispose?(): void }) => prompt("custom", undefined, () => new Promise<unknown>((resolve) => {
				const panel: Panel = { open: true, component: undefined as unknown as Component, press: (data) => panel.component.handleInput?.(data), text: () => panel.component.render(120).join("\n") };
				const done = (value?: unknown) => { if (!panel.open) return; panel.open = false; panel.component?.dispose?.(); resolve(value); };
				panel.component = factory({ requestRender: () => {}, terminal }, { fg: (_color: string, value: string) => value, bold: (value: string) => value, bg: (_color: string, value: string) => value, style: (value: string) => value }, {}, done);
				panels.push(panel);
			})),
		},
		isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => true, abort: () => {},
		modelRegistry: { find: (provider: string, id: string) => world.models.get(`${provider}/${id}`), hasConfiguredAuth: () => true, streamSimple: (model: unknown, context: Parameters<typeof lensStream>[2], options: unknown) => lensStream(world, model, context, options) },
		getContextUsage: () => undefined,
	} as unknown as ExtensionContext;
	return { home, bare, root, git, world, runner, link, session, notes, sent, selects, flows, statuses, panels, terminal, userMessages, prompts, io, ctx, ci, lens, ...await load({ io, runner, link, session, sent, flows, ci, userMessages, world, lens, now: () => { world.onNow?.(); return new Date(world.clock?.() ?? Date.now()).toISOString(); } }) };
}
/** La terminal que recibe el panel en su `tui` (#153). reports: lo que le llegó a rex por OSC 7501, en orden. programStatus: lo
 * último, como lo guarda ProcessTerminal. */
export interface FakeTerminal { rows: number; columns: number; reports: ProgramStatus[]; programStatus: ProgramStatus | undefined; setProgramStatus(status: ProgramStatus): void }
export function fakeTerminal(): FakeTerminal {
	return { rows: 24, columns: 120, reports: [], programStatus: undefined, setProgramStatus(status) { this.programStatus = status.state === "clear" ? undefined : status; this.reports.push(status); } };
}
/** El panel del flujo como lo ve Pi: press le manda una tecla; text, lo que dibuja. */
export interface Panel { open: boolean; component: Component & { dispose?(): void }; press: (data: string) => void; text: () => string }
interface SessionDouble { entries: { type: "custom"; customType: string; data: unknown; id: string }[]; answers: (string | undefined)[]; inputs: (string | undefined | Promise<string | undefined>)[] }
interface Loaded { tools: Map<string, ToolDefinition>; commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>; handlers: Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>; active: () => string[] }
/** flows: lo que el flujo le contó al workspace por FLOW_EVENT, en orden. */
interface Base { terminal: FakeTerminal; lens: LensPolicy; home: string; bare: string; root: string; git: (cwd: string, ...args: string[]) => string; world: FlowWorld; runner: Runner; link: FlowWorkspaceLink; session: SessionDouble; notes: { message: string; type: string | undefined }[]; sent: { customType: string; content: string }[]; selects: { title: string; options: string[] }[]; flows: (FlowView | undefined)[]; /** La línea de estado del pie (`setStatus`) cada vez que la sesión la cambió: la última es lo que la sesión sabe del flujo. */ statuses: (string | undefined)[]; panels: Panel[]; userMessages: { content: string; deliverAs: string | undefined }[]; prompts: string[]; io: ReturnType<typeof testIo>; ctx: ExtensionContext; ci: CiPolicy }
export type Fixture = Base & Loaded;

/** Carga la extensión en un Pi falso, como al abrir OMI: el mismo vínculo y la misma rama de la sesión. */
export async function load(f: Pick<Base, "io" | "runner" | "link" | "session" | "sent"> & Partial<Pick<Base, "flows" | "ci" | "userMessages" | "world" | "lens">> & { now?: () => string }): Promise<Loaded> {
	const tools = new Map<string, ToolDefinition>(), commands = new Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>();
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	let active = ["read", "bash", "edit", "write"];
	const pi = {
		registerTool: (tool: ToolDefinition) => { tools.set(tool.name, tool); },
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => { commands.set(name, command.handler); },
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
		appendEntry: (customType: string, data: unknown) => { f.session.entries.push({ type: "custom", customType, data, id: String(f.session.entries.length) }); },
		getActiveTools: () => active, setActiveTools: (names: string[]) => { active = names; },
		getAllTools: () => [...tools.keys(), "bash"].map((name) => ({ name })),
		sendMessage: (message: { customType: string; content: string }) => { f.sent.push(message); },
		sendUserMessage: async (content: string, options?: { deliverAs?: string }) => { f.userMessages?.push({ content, deliverAs: options?.deliverAs }); },
		setModel: async () => true, setThinkingLevel: () => {},
		events: { emit: (name: string, data: unknown) => { if (name === FLOW_EVENT) f.flows?.push(flowView(data)); }, on: () => () => {} },
	} as unknown as ExtensionAPI;
	const profiles = { readCatalog: async () => f.world?.catalog ?? { version: 1 as const, defaultProfile: null, profiles: [] } };
	await flowExtension(f.io, [], { link: f.link, offline: false, profiles, runner: f.runner, ...(f.ci ? { ci: f.ci } : {}), ...(f.lens ? { lens: f.lens } : {}), ...(f.now ? { now: f.now } : {}) }).factory(pi);
	return { tools, commands, handlers, active: () => active };
}

export function drive(f: Fixture, loaded: Loaded = f) {
	const emit = (name: string, event: unknown) => emitLikePi(loaded.handlers.get(name) ?? [], name, event, f.ctx);
	const state = (issue = 42) => readFlowState(join(f.root, ".git"), issue);
	/** Lo que hace falta para diagnosticar un flujo que no llegó adonde se esperaba: su estado en disco, lo que la sesión muestra en el pie y los últimos avisos. */
	const diagnose = async () => {
		const saved = await state().catch((error: unknown) => `ilegible: ${String(error)}`);
		return JSON.stringify({ estado: typeof saved === "string" || !saved ? saved : { status: saved.status, step: saved.step, stage: saved.stage, reason: saved.reason?.slice(0, 300), rondas: saved.rounds?.map((round) => [round.number, round.stage]), owner: saved.owner?.session }, pie: f.statuses.at(-1), avisos: f.notes.slice(-6).map((note) => `${note.type ?? "info"}: ${note.message.slice(0, 200)}`) }, null, 1);
	};
	return {
		emit,
		/** Espera a que el flujo esté en `want` en el disco. Pausado, espera también a que la sesión lo sepa (su pie dice «pausado», o ya no dice nada):
		 * el estado se escribe antes de que la sesión lo guarde en memoria, y un /omi-flow en esa ventana contesta «ya está corriendo» y no retoma
		 * nada: el flujo queda pausado y el test espera para siempre. Si la sesión sigue creyendo que corre después de 2 s, falla acá, con
		 * `diagnose`, y no más adelante en un `done` que nunca llega. Una sesión cerrada (`session_shutdown`) ya no muestra nada: con ella se espera
		 * el disco con `until`. */
		async reached(want: string, ms = 30000) {
			await until(async () => (await state())?.status === want, `el flujo ${want}`, ms, diagnose);
			if (want !== "paused") return;
			const end = Date.now() + 2000, knows = () => { const last = f.statuses.at(-1); return last === undefined || last.endsWith("pausado"); };
			while (!knows() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
			if (!knows()) throw new Error(`No pasó a tiempo: el flujo quedó pausado en el disco pero la sesión sigue creyendo que corre\n${await diagnose()}`);
		},
		diagnose,
		command: (args: string) => loaded.commands.get("omi-flow")!(args, f.ctx),
		/** Una llamada del modelo: pasa por tool_call como en Pi. */
		async call(name: string, params: Record<string, unknown>) {
			const blocked = await emit("tool_call", { toolName: name, input: params, toolCallId: "c" });
			if (blocked && typeof blocked === "object" && "block" in blocked) {
				await emit("tool_execution_end", { toolName: name, toolCallId: "c", isError: true });
				return { blocked: true, text: String((blocked as { reason?: string }).reason ?? "") };
			}
			const result = await loaded.tools.get(name)!.execute("c", params, new AbortController().signal, undefined, f.ctx as never);
			await emit("tool_execution_end", { toolName: name, toolCallId: "c", result, isError: false });
			return { blocked: false, result, text: result.content.map((part: { type: string; text?: string }) => part.type === "text" ? part.text ?? "" : "").join("\n") };
		},
		/** Fin del turno del modelo, como lo cierra Pi. */
		async settle(aborted = false) {
			const before = await emit("agent_before_settle", { entries: [], continue: false, outcome: aborted ? "aborted" : "completed", context: { pendingMessages: [] } });
			if (before && typeof before === "object" && "continue" in before && before.continue) return "continued";
			await emit("agent_settled", { aborted });
			return "settled";
		},
		state,
	};
}

/** Un hallazgo del artefacto omi-review-v1 de Claude Review; `id` y la ubicación se completan si faltan. */
export interface ReviewFinding { id?: string; severity: string; message: string; path?: string | null; line?: number | null }
/** Cómo termina un disparo de claude-review.yml (#174). */
export interface ReviewReply {
	findings?: ReviewFinding[];
	/** Campos del artefacto que pisan los verdaderos: el HEAD, la correlación, `state`… */
	artifact?: Record<string, unknown>;
	/** El texto del artefacto tal cual, por ejemplo uno que no es un JSON. */
	raw?: string;
	/** Campos del run que pisan los verdaderos: `conclusion`, `waits`, `hidden`, `title`… */
	run?: Partial<WorkflowRunFake>;
	/** Cuántos runs aparecen por el disparo (2: la correlación repetida). Sin esto, uno. */
	copies?: number;
	/** Un run más con la misma correlación que GitHub muestra recién en la segunda lista de runs: después de que el primero ya apareció. */
	lateCopy?: boolean;
	/** El run no deja artefacto. */
	noArtifact?: boolean;
}
let nextRun = 9000;
/** GitHub corre claude-review.yml en cada disparo: deja un run con el `run-name` de omi-review-v1 («omi-review-v1 PR #N <correlación>») y su artefacto. `reply` dice cómo termina, o es
 * una función del disparo (y de cuántos van) que lo dice; si devuelve undefined, no aparece ningún run. */
export function claudeReview(f: Pick<Fixture, "world" | "bare" | "git">, reply: ReviewReply | ((dispatch: Dispatch, count: number) => ReviewReply | undefined) = {}): void {
	f.world.onDispatch = (dispatch) => {
		const given = typeof reply === "function" ? reply(dispatch, f.world.dispatches.length) : reply;
		if (!given) return;
		for (let copy = 0; copy < (given.copies ?? 1) + (given.lateCopy ? 1 : 0); copy++) {
			const id = ++nextRun, main = f.git(f.bare, "rev-parse", "refs/heads/main"), correlation = dispatch.inputs.correlation_id ?? "";
			const findings = (given.findings ?? []).map((item, index) => ({ id: `F${index + 1}`, path: null, line: null, ...item }));
			const review = given.raw ?? { version: 1, contract: "omi-review-v1", repo: REPO, pr: Number(dispatch.inputs.pr), headSha: dispatch.inputs.sha, baseSha: main, diffBaseSha: main, workflowSha: main, materialHash: "f".repeat(64), materialComplete: true, fileCount: 1,
				correlationId: correlation, runId: id, runAttempt: 1, state: "complete", verdict: findings.length ? "findings" : "pass", findings, ...given.artifact };
			f.world.runs.push({ id, title: `omi-review-v1 PR #${dispatch.inputs.pr} ${correlation}`, createdAt: new Date().toISOString(), status: "completed", conclusion: "success", attempt: 1,
				...(copy >= (given.copies ?? 1) ? { hidden: 1 } : {}), ...(given.noArtifact ? {} : { artifact: { name: `omi-review-v1-${correlation}-${id}-1`, review } }), ...given.run });
		}
	};
}

/** Espera a que `check` se cumpla. Si no pasa a tiempo, el error dice qué se esperaba y, con `detail`, cómo estaba todo en ese momento. */
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 30000, detail?: () => string | Promise<string>): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`No pasó a tiempo: ${what}${detail ? `\n${await detail()}` : ""}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
