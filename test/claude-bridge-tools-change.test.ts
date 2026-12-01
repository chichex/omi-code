// Parche de pi-claude-bridge (patches/): una tool habilitada a mitad de un run llega a Claude Code.
// El harness habilita edit/write al activar un paso, en el mismo run; el bridge la servía recién
// en el próximo prompt. Claude Code es un doble del SDK (setQuery): sin login, red ni cuota.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, beforeEach, test } from "node:test";

// Antes de cargar el bridge: lee HOME y CLAUDE_CONFIG_DIR al importarse y escribe sesiones ahí.
const root = mkdtempSync(join(tmpdir(), "omi-bridge-tools-"));
Object.assign(process.env, { HOME: root, PI_CODING_AGENT_DIR: join(root, "agent"), CLAUDE_CONFIG_DIR: join(root, "claude"), CLAUDE_BRIDGE_DEBUG_PATH: join(root, "bridge.log") });
after(() => rmSync(root, { recursive: true, force: true }));

type Tool = { name: string; description: string; parameters: Record<string, unknown> };
type SdkMessage = Record<string, unknown>;
type Gate = { wait: Promise<void>; open: () => void };
type Launch = { prompt: string; session: string; cwd: string; tools: string[] };
type Server = { instance: { connect(transport: unknown): Promise<void> } };
type Bridge = {
	default(pi: unknown): void;
	__test: { setQuery(fn: unknown): void; resetSharedSession(): void; activeQueryContexts: Set<{ dispatchedToolCalls: Set<string> }> };
};

const { createJiti } = await import("jiti");
const jiti = createJiti(import.meta.url, { tryNative: false, moduleCache: false });
const bridge = await jiti.import<Bridge>(fileURLToPath(import.meta.resolve("pi-claude-bridge/src/index.ts")));
const { createSession, getSessionPath } = await import("cc-session-io");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

let provider: { models: { id: string }[]; streamSimple(model: unknown, context: unknown, options: unknown): { result(): Promise<{ content: { type: string; text?: string }[] }> } } | undefined;
bridge.default({ on() {}, registerProvider(_name: string, config: typeof provider) { provider = config; } });
assert.ok(provider, "el bridge registra su provider");
const model = provider.models[0];
assert.ok(model, "el bridge registra al menos un modelo");

const tool = (name: string): Tool => ({ name, description: name, parameters: { type: "object", properties: { path: { type: "string" } } } });
const planning = [tool("read"), tool("omi_workflow")];
const implementing = [...planning, tool("edit"), tool("write")];
const user = { role: "user", content: "seguí", timestamp: 1 };
const toolResult = { role: "toolResult", toolCallId: "call-step", toolName: "omi_workflow", content: [{ type: "text", text: "Paso C1 activo" }], isError: false, timestamp: 2 };
const gate = (): Gate => { let open = () => {}; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; };

/** Las tools que Claude Code listaría del servidor MCP de la consulta, por el protocolo real. */
async function listed(servers: Record<string, Server> | undefined): Promise<string[]> {
	const server = servers?.["custom-tools"];
	if (!server) return [];
	const [client, host] = InMemoryTransport.createLinkedPair();
	await server.instance.connect(host);
	const mcp = new Client({ name: "probe", version: "1" });
	await mcp.connect(client);
	const { tools } = await mcp.listTools();
	await mcp.close();
	return tools.map((t) => t.name).sort();
}

let launches: Launch[] = [];
let continued: Gate;

beforeEach(() => {
	bridge.__test.resetSharedSession();
	bridge.__test.activeQueryContexts.clear();
	launches = [];
	continued = gate();
	// Primera consulta: pide omi_workflow y espera el resultado. Si recibe el resultado (misma
	// consulta), contesta "misma consulta". Una consulta nueva contesta "consulta nueva".
	bridge.__test.setQuery(({ prompt, options }: { prompt: AsyncIterable<{ uuid: string; message: { content: { type: string; text?: string }[] } }>; options: { sessionId?: string; resume?: string; cwd: string; mcpServers?: Record<string, Server> } }) => {
		const sessionId = options.sessionId ?? options.resume ?? "missing";
		const path = getSessionPath(sessionId, options.cwd, process.env.CLAUDE_CONFIG_DIR);
		let parentUuid: string | null = null;
		const record = (role: "user" | "assistant", content: unknown, uuid?: string) => {
			const builder = createSession({ projectPath: options.cwd, sessionId });
			if (role === "assistant") builder.addAssistantMessage(content as never); else builder.addUserMessage(content as never);
			const value: { uuid: string; message: unknown; parentUuid: string | null } = { ...(builder.records[0] as { uuid: string; message: unknown }), ...(uuid ? { uuid } : {}), parentUuid };
			parentUuid = value.uuid;
			mkdirSync(dirname(path), { recursive: true });
			appendFileSync(path, JSON.stringify(value) + "\n");
			return value;
		};
		const first = launches.length === 0;
		const assistant = (content: unknown[], id: string): SdkMessage => ({ type: "assistant", parent_tool_use_id: null, uuid: record("assistant", content).uuid, session_id: sessionId, message: { id, model: model.id, content } });
		const gen = (async function* (): AsyncGenerator<SdkMessage> {
			const input = prompt[Symbol.asyncIterator]();
			const initial = (await input.next()).value as { uuid: string; message: { content: { type: string; text?: string }[] } };
			void input.next().catch(() => {});
			launches.push({ prompt: initial.message.content.map((block) => block.text ?? "").join(""), session: sessionId, cwd: options.cwd, tools: await listed(options.mcpServers) });
			record("user", initial.message.content, initial.uuid);
			yield { type: "system", subtype: "init", session_id: sessionId };
			yield { type: "user", isReplay: true, parent_tool_use_id: null, uuid: initial.uuid, session_id: sessionId, message: initial.message };
			if (first) {
				yield assistant([{ type: "tool_use", id: "call-step", name: "mcp__custom-tools__omi_workflow", input: { path: "C1" } }], "msg-step");
				await continued.wait;
				for (const c of bridge.__test.activeQueryContexts) c.dispatchedToolCalls.add("call-step");
				const result = record("user", [{ type: "tool_result", tool_use_id: "call-step", content: "Paso C1 activo" }]);
				yield { type: "user", parent_tool_use_id: null, uuid: result.uuid, message: result.message };
			}
			const text = first ? "misma consulta" : "consulta nueva";
			yield assistant([{ type: "text", text }], `msg-${launches.length}`);
			yield { type: "result", subtype: "success", is_error: false, result: text, session_id: sessionId };
		})() as AsyncGenerator<SdkMessage> & { interrupt(): Promise<void>; close(): void };
		gen.interrupt = async () => {};
		gen.close = () => { continued.open(); };
		return gen;
	});
});
after(() => bridge.__test.setQuery(null));

/** Cómo le llega a un provider el cambio de tools: plano (`context.tools`) o como lo arma pi 1.7, con un
 * mensaje `system` que declara `toolsAdded`/`toolsRemoved` y un prompt que se re-renderiza con setActiveTools. */
type Shape = "plano" | "pi";
const system = (content: string, added: Tool[], removed: Tool[] = []) => ({ role: "system", content, timestamp: 1, ...(added.length ? { toolsAdded: added } : {}), ...(removed.length ? { toolsRemoved: removed } : {}) });

async function runStep(shape: Shape, toolsAfterStep: Tool[]): Promise<string> {
	const call = (messages: unknown[], tools: Tool[]) => provider!.streamSimple(model, shape === "plano" ? { messages, tools } : { messages }, { sessionId: "pi-harness" });
	const head = shape === "pi" ? [system("Prompt de la receta", planning)] : [];
	const step = await call([...head, user], planning).result();
	const added = toolsAfterStep.filter((t) => !planning.some((p) => p.name === t.name));
	const removed = planning.filter((p) => !toolsAfterStep.some((t) => t.name === p.name));
	const delta = shape === "pi" && (added.length || removed.length) ? [system("Prompt de implementar", added, removed)] : [];
	const continuation = call([...head, user, step, ...delta, toolResult], toolsAfterStep);
	continued.open();
	const answer = await continuation.result();
	return answer.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}
/** La consulta nueva sigue la misma conversación: su sesión de Claude Code ya trae la llamada al paso. */
const continuesConversation = (launch: Launch) => readFileSync(getSessionPath(launch.session, launch.cwd, process.env.CLAUDE_CONFIG_DIR), "utf8").includes("call-step");

for (const shape of ["plano", "pi"] as const) {
	test(`bridge parcheado (${shape}): con las mismas tools, el resultado vuelve a la consulta parqueada`, async () => {
		assert.equal(await runStep(shape, planning), "misma consulta");
		assert.equal(launches.length, 1, "no abre otra consulta si las tools no cambiaron");
		assert.deepEqual(launches[0]?.tools, ["omi_workflow", "read"]);
	});

	test(`bridge parcheado (${shape}): si el run habilita edit/write, sigue en una consulta nueva que las sirve`, async () => {
		assert.equal(await runStep(shape, implementing), "consulta nueva");
		assert.equal(launches.length, 2, "descarta la consulta parqueada con la lista vieja");
		const [, replacement] = launches;
		assert.ok(replacement);
		assert.deepEqual(replacement.tools, ["edit", "omi_workflow", "read", "write"], "Claude Code ve edit y write sin esperar otro prompt");
		assert.ok(continuesConversation(replacement), "la consulta nueva trae la conversación hasta el paso, no empieza de cero");
		assert.match(replacement.prompt, /tools changed/i, "le dice al modelo por qué sigue en otra consulta");
	});

	test(`bridge parcheado (${shape}): si el run quita una tool, deja de servirla en ese mismo turno`, async () => {
		assert.equal(await runStep(shape, [tool("read")]), "consulta nueva");
		assert.deepEqual(launches[1]?.tools, ["read"]);
	});
}
