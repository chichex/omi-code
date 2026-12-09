// Frontera de OMI Flow para tests: Git real (origin es un repo bare local detrás de la URL de GitHub), `gh` falso en memoria
// y un Pi falso que registra tools, comandos, eventos y lo que se le manda al modelo. Nunca red ni modelo.
import { execFileSync } from "node:child_process";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { processRunner, type Runner } from "../../src/core/exec.ts";
import { readFlowState } from "../../src/flow/state.ts";
import { flowExtension } from "../../src/tui/flow/extension.ts";
import { FLOW_EVENT, flowView, type FlowView } from "../../src/tui/flow/event.ts";
import { FlowWorkspaceLink } from "../../src/tui/flow/workspace.ts";
import { tempDir, testIo } from "./io.ts";
import { emitLikePi } from "./pi-events.ts";

export const REPO = "test/repo";
const URL = `https://github.com/${REPO}.git`;
/** Pasa si value.txt dice 2: el pedido de los tests. Antes de tocar código, en rojo. */
export const GATE = `node -e "process.exit(require('fs').readFileSync('value.txt','utf8').trim()==='2'?0:1)"`;
export const flowFile = (implementation: Record<string, unknown> = {}, pr: Record<string, unknown> = { auto: true }, extra: unknown[] = []) =>
	({ version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { auto: true, gates: [GATE], ...implementation } }, { id: "pr", settings: pr }, ...extra] });

interface Pull { number: number; head: string; title: string; body: string; state: "OPEN" | "MERGED" | "CLOSED" }
export interface FlowWorld { issues: Map<number, { title: string; body: string }>; pulls: Pull[]; calls: string[][] }

export async function flowFixture(t: TestContext, options: { flow?: unknown; dirty?: Record<string, string> } = {}): Promise<Fixture> {
	const home = await realpath(await tempDir(t)), bare = join(home, "origin.git"), root = join(home, "repo");
	const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
	await mkdir(bare); git(bare, "init", "--bare", "-b", "main"); await mkdir(root);
	git(root, "init", "-b", "main"); git(root, "config", "user.email", "test@example.test"); git(root, "config", "user.name", "Test"); git(root, "config", "commit.gpgsign", "false");
	git(root, "remote", "add", "origin", URL); git(root, "config", `url.${bare}.insteadOf`, URL);
	await writeFile(join(root, "value.txt"), "1\n");
	if (options.flow !== undefined) { await mkdir(join(root, ".omi")); await writeFile(join(root, ".omi/flow.json"), JSON.stringify(options.flow, null, 2)); }
	git(root, "add", "."); git(root, "commit", "-q", "-m", "chore: inicial"); git(root, "push", "-q", "origin", "main");
	for (const [path, content] of Object.entries(options.dirty ?? {})) await writeFile(join(root, path), content);
	const world: FlowWorld = { issues: new Map([[42, { title: "Que value valga 2", body: "El valor tiene que ser 2." }]]), pulls: [], calls: [] };
	const runner: Runner = { async run(command, args, opts) {
		if (command === "git" && args.includes("get-url")) return { code: 0, stdout: `${URL}\n`, stderr: "" };
		if (command !== "gh") return processRunner.run(command, args, opts);
		world.calls.push(args);
		const out = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: "" });
		const issueJson = (n: number) => { const issue = world.issues.get(n); return issue && { number: n, ...issue, url: `https://github.com/${REPO}/issues/${n}`, state: "OPEN" }; };
		const pullJson = (p: Pull) => ({ number: p.number, url: `https://github.com/${REPO}/pull/${p.number}`, state: p.state, isDraft: true, headRefName: p.head, headRefOid: git(bare, "rev-parse", `refs/heads/${p.head}`), isCrossRepository: false });
		if (args[0] === "repo" && args[1] === "view") return out({ nameWithOwner: REPO, hasIssuesEnabled: true, isFork: false, defaultBranchRef: { name: "main" } });
		if (args[0] === "issue" && args[1] === "view") { const issue = issueJson(Number(args[2])); return issue ? out(issue) : { code: 1, stdout: "", stderr: "no existe" }; }
		if (args[0] === "issue" && args[1] === "create") {
			const number = Math.max(...world.issues.keys()) + 1;
			world.issues.set(number, { title: args[args.indexOf("--title") + 1]!, body: opts?.input ?? "" });
			return { code: 0, stdout: `https://github.com/${REPO}/issues/${number}\n`, stderr: "" };
		}
		if (args[0] === "pr" && args[1] === "list") return out(world.pulls.filter((p) => p.head === args[args.indexOf("--head") + 1]).map(pullJson));
		if (args[0] === "pr" && args[1] === "create") {
			world.pulls.push({ number: 100 + world.pulls.length, head: args[args.indexOf("--head") + 1]!, title: args[args.indexOf("--title") + 1]!, body: opts?.input ?? "", state: "OPEN" });
			return { code: 0, stdout: `https://github.com/${REPO}/pull/${99 + world.pulls.length}\n`, stderr: "" };
		}
		throw new Error(`gh no previsto: ${args.join(" ")}`);
	} };
	const link = new FlowWorkspaceLink();
	const session: SessionDouble = { entries: [], answers: [], inputs: [] };
	const notes: { message: string; type: string | undefined }[] = [], sent: { customType: string; content: string }[] = [], selects: { title: string; options: string[] }[] = [], flows: (FlowView | undefined)[] = [];
	const io = testIo({ homeDir: home, cwd: root });
	const ctx = {
		cwd: root, hasUI: true, mode: "tui", model: undefined, thinkingLevel: "off",
		sessionManager: { getSessionId: () => "s1", getBranch: () => session.entries, getEntries: () => session.entries, getSessionFile: () => join(home, "s1.jsonl") },
		ui: {
			notify: (message: string, type?: string) => { notes.push({ message, type }); },
			select: async (title: string, options: string[]) => { selects.push({ title, options }); return session.answers.shift(); },
			input: async () => session.inputs.shift(), setStatus: () => {},
		},
		isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => true, abort: () => {},
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => true }, getContextUsage: () => undefined,
	} as unknown as ExtensionContext;
	return { home, bare, root, git, world, runner, link, session, notes, sent, selects, flows, io, ctx, ...await load({ io, runner, link, session, sent, flows }) };
}
interface SessionDouble { entries: { type: "custom"; customType: string; data: unknown; id: string }[]; answers: (string | undefined)[]; inputs: (string | undefined)[] }
interface Loaded { tools: Map<string, ToolDefinition>; commands: Map<string, (args: string, ctx: ExtensionContext) => Promise<void>>; handlers: Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>; active: () => string[] }
/** flows: lo que el flujo le contó al workspace por FLOW_EVENT, en orden. */
interface Base { home: string; bare: string; root: string; git: (cwd: string, ...args: string[]) => string; world: FlowWorld; runner: Runner; link: FlowWorkspaceLink; session: SessionDouble; notes: { message: string; type: string | undefined }[]; sent: { customType: string; content: string }[]; selects: { title: string; options: string[] }[]; flows: (FlowView | undefined)[]; io: ReturnType<typeof testIo>; ctx: ExtensionContext }
export type Fixture = Base & Loaded;

/** Carga la extensión en un Pi falso, como al abrir OMI: el mismo vínculo y la misma rama de la sesión. */
export async function load(f: Pick<Base, "io" | "runner" | "link" | "session" | "sent"> & Partial<Pick<Base, "flows">>): Promise<Loaded> {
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
		setModel: async () => true, setThinkingLevel: () => {},
		events: { emit: (name: string, data: unknown) => { if (name === FLOW_EVENT) f.flows?.push(flowView(data)); }, on: () => () => {} },
	} as unknown as ExtensionAPI;
	const profiles = { readCatalog: async () => ({ version: 1 as const, defaultProfile: null, profiles: [] }) };
	await flowExtension(f.io, [], { link: f.link, offline: false, profiles, runner: f.runner }).factory(pi);
	return { tools, commands, handlers, active: () => active };
}

export function drive(f: Fixture, loaded: Loaded = f) {
	const emit = (name: string, event: unknown) => emitLikePi(loaded.handlers.get(name) ?? [], name, event, f.ctx);
	return {
		emit,
		command: (args: string) => loaded.commands.get("omi-flow")!(args, f.ctx),
		/** Una llamada del modelo: pasa por tool_call como en Pi. */
		async call(name: string, params: Record<string, unknown>) {
			const blocked = await emit("tool_call", { toolName: name, input: params, toolCallId: "c" });
			if (blocked && typeof blocked === "object" && "block" in blocked) return { blocked: true, text: String((blocked as { reason?: string }).reason ?? "") };
			const result = await loaded.tools.get(name)!.execute("c", params, new AbortController().signal, undefined, f.ctx as never);
			return { blocked: false, result, text: result.content.map((part: { type: string; text?: string }) => part.type === "text" ? part.text ?? "" : "").join("\n") };
		},
		/** Fin del turno del modelo, como lo cierra Pi. */
		async settle(aborted = false) {
			const before = await emit("agent_before_settle", { entries: [], continue: false, outcome: aborted ? "aborted" : "completed", context: { pendingMessages: [] } });
			if (before && typeof before === "object" && "continue" in before && before.continue) return "continued";
			await emit("agent_settled", { aborted });
			return "settled";
		},
		state: (issue = 42) => readFlowState(join(f.root, ".git"), issue),
	};
}

export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 30000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`No pasó a tiempo: ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}
