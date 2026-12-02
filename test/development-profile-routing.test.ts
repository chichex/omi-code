import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { agentDir } from "../src/core/paths.ts";
import { developmentHarnessExtension } from "../src/tui/development.ts";
import { modelProfileStore } from "../src/tui/development-profile-store.ts";
import { issueDevelopmentTicket } from "../src/tui/development-tickets.ts";
import { subagentsExtension } from "../src/tui/subagents.ts";
import type { ModelProfile } from "../src/harness/model-profiles.ts";
import { developmentFixture } from "./helpers/development.ts";
import { completion } from "./helpers/foreign-config.ts";
import { testIo } from "./helpers/io.ts";

const model = (provider: string) => ({ provider, id: "m" });
const issue = { issue: 42, url: "https://github.com/test/repo/issues/42" };
const normal: ModelProfile = { name: "Cambios", models: { explore: model("scout"), plan: model("planner") } };
const explored = { references: [{ path: "value.cjs", line: 1, detail: "Valor de base" }], findings: ["Leído"], approach: "Seguir", missingFoundation: [], dependencies: [], disposition: "continue", reason: "Listo" };
function toolCall(name: string, args: unknown, index: number): string {
	const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: `fake-${index}`, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	return chunk({ role: "assistant", tool_calls: [{ index: 0, id: `call_${index}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] }, null) + chunk({}, "tool_calls") + "data: [DONE]\n\n";
}
async function runtime(t: TestContext, profile?: ModelProfile, reasoning = false) {
	const f = await developmentFixture(t);
	const requests: string[] = []; const notices: string[] = [];
	// El effort que llegó al proveedor en cada pedido, en orden: "proveedor:nivel".
	const efforts: string[] = [];
	const steps: (string | number)[] = [];
	const server = createServer((request, response) => {
		// Pi puede sondear transporte o catálogo; acá contamos los POST que llevan contexto.
		if (request.method !== "POST") { request.resume(); response.writeHead(204); response.end(); return; }
		const provider = request.url!.split("/")[1]!; const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => { try { efforts.push(`${provider}:${(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { reasoning_effort?: string }).reasoning_effort ?? "-"}`); } catch { efforts.push(`${provider}:?`); } });
		requests.push(provider);
		const next = steps.shift();
		if (typeof next === "number") { response.writeHead(next, { "content-type": "application/json", "retry-after": "0" }); response.end(JSON.stringify({ error: { message: "Overloaded" } })); }
		else { response.writeHead(200, { "content-type": "text/event-stream" }); response.end(next ?? completion()); }
	});
	await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
	const dir = agentDir(f.home);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "models.json"), JSON.stringify({ providers: Object.fromEntries(["base", "scout", "planner", "noauth"].map(provider => [provider, {
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/${provider}/v1`, api: "openai-completions", ...(provider === "noauth" ? {} : { apiKey: "test" }), models: [{ id: "m", ...(reasoning ? { reasoning: true } : {}) }],
	}])) }));
	if (profile) await modelProfileStore(dir).pinSelection({ commonDir: f.checkout.commonDir, ...issue }, profile);
	const open = async (manager: SessionManager, mode?: "tui") => {
		const cwd = f.checkout.root; const settingsManager = SettingsManager.inMemory({ defaultProvider: "base", defaultModel: "m" });
		const loader = new DefaultResourceLoader({ cwd, agentDir: dir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [developmentHarnessExtension(testIo({ homeDir: f.home, cwd }), [], { runner: f.runner }), subagentsExtension()] });
		await loader.reload();
		const { session } = await createAgentSession({ cwd, agentDir: dir, resourceLoader: loader, settingsManager, sessionManager: manager });
		await session.bindExtensions({ ...(mode ? { mode } : {}), uiContext: { notify: (message: string) => { notices.push(message); }, setStatus: () => {}, confirm: async () => true, select: async () => undefined } as unknown as ExtensionUIContext });
		t.after(() => session.dispose());
		return session;
	};
	const begin = async (session: Awaited<ReturnType<typeof open>>) => {
		const token = issueDevelopmentTicket({ kind: "start", sessionFile: f.manager.getSessionFile()!, issue: 42 });
		await session.prompt(`/omi-work begin ${token}`);
		for (let i = 0; !requests.length && i < 300; i++) await new Promise(resolve => setTimeout(resolve, 10));
		await session.waitForIdle();
	};
	return { home: f.home, requests, efforts, steps, notices, open, begin, manager: f.manager, restore: (mode?: "tui") => open(SessionManager.open(f.manager.getSessionFile()!), mode) };
}

test("Pi real: continuación tras tool cambia de proveedor; el subagente usa el físico de Planificar", async t => {
	const r = await runtime(t, normal);
	r.steps.push(toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3),
		toolCall("subagent", { agent: "scout", task: "Revisá el archivo", background: false }, 4));
	const first = await r.open(r.manager);
	await r.begin(first);
	assert.deepEqual(r.requests.slice(0, 6), ["scout", "scout", "scout", "planner", "planner", "planner"], r.notices.join(" | "));
	assert.equal(r.requests.includes("base"), false);
	first.dispose();
	const second = await r.restore();
	const from = r.requests.length;
	await second.prompt("Continuar planificación");
	await second.waitForIdle();
	assert.equal(r.requests[from], "planner");
	const chosen = second.modelRuntime.getModel("base", "m");
	assert.ok(chosen);
	await second.setModel(chosen);
	const afterChange = r.requests.length;
	await second.prompt("El cambio de modelo base no altera Planificar");
	await second.waitForIdle();
	assert.equal(r.requests[afterChange], "planner");
	await second.prompt("/omi-work stop");
	assert.equal(second.model?.provider, "base", r.notices.join(" | "));
	await second.prompt("Pregunta general");
	await second.waitForIdle();
	assert.equal(r.requests.at(-1), "base", "salir recupera el modelo base sin cambiar el default");
});

test("Pi real: el orquestador reemplaza al base y cada etapa lleva su effort, también al subagente", async t => {
	const r = await runtime(t, { name: "Tabla", orchestrator: { ...model("planner"), thinking: "high" }, models: { explore: { ...model("scout"), thinking: "low" } } }, true);
	r.steps.push(toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3),
		toolCall("subagent", { agent: "scout", task: "Revisá el archivo", background: false }, 4));
	const session = await r.open(r.manager);
	await r.begin(session);
	// Explorar tiene celda; Planificar no: usa el orquestador, y el subagente que delega hereda su modelo y su effort.
	assert.deepEqual(r.requests.slice(0, 6), ["scout", "scout", "scout", "planner", "planner", "planner"], r.notices.join(" | "));
	assert.equal(r.requests.includes("base"), false, "con orquestador el modelo base no recibe nada");
	assert.deepEqual(r.efforts.slice(0, 6), ["scout:low", "scout:low", "scout:low", "planner:high", "planner:high", "planner:high"]);
	await session.prompt("/omi-work status");
	assert.match(r.notices.join(" | "), /Perfil Tabla · Orquestador: planner\/m · high/);
	await session.prompt("/omi-work stop");
	assert.equal(session.model?.provider, "base", "salir del trabajo devuelve el modelo del chat");
});

test("Pi real: un perfil sólo con orquestador enruta todo el trabajo y falla cerrado si no está", async t => {
	const r = await runtime(t, { name: "Solo", orchestrator: model("planner"), models: {} });
	const session = await r.open(r.manager);
	await r.begin(session);
	assert.ok(r.requests.length && r.requests.every(provider => provider === "planner"), `${r.requests}: ${r.notices.join(" | ")}`);
	const missing = await runtime(t, { name: "Roto", orchestrator: model("missing"), models: {} });
	const broken = await missing.open(missing.manager);
	await missing.begin(broken).catch(() => {});
	assert.deepEqual(missing.requests, [], "sin el orquestador no se despacha al base");
	const error = missing.manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "error");
	assert.match(JSON.stringify(error ?? missing.notices), /Orquestador · missing\/m/);
});

for (const provider of ["missing", "noauth"]) test(`Pi real: ${provider} no despacha al base ni al modelo anterior`, async t => {
	const r = await runtime(t, { ...normal, models: { ...normal.models, plan: model(provider) } });
	r.steps.push(toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3));
	const session = await r.open(r.manager);
	await r.begin(session);
	assert.deepEqual(r.requests, ["scout", "scout", "scout"], r.notices.join(" | "));
	const error = r.manager.getBranch().findLast(e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "error");
	assert.match(JSON.stringify(error ?? r.notices), new RegExp(`Planificar.*${provider}/m`));
	await session.reload();
	await session.prompt("Continuar");
	assert.deepEqual(r.requests, ["scout", "scout", "scout"]);
});

test("Pi real: retry se queda en el modelo asignado y una etapa sin asignación conserva el base", async t => {
	const r = await runtime(t, { ...normal, models: { explore: model("scout") } });
	r.steps.push(503, toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3));
	const session = await r.open(r.manager);
	await r.begin(session);
	assert.deepEqual(r.requests.slice(0, 5), ["scout", "scout", "scout", "scout", "base"], r.notices.join(" | "));
});

test("Pi real: navegar el árbol conserva el modelo base autorizado en cada rama", async t => {
	const r = await runtime(t, { ...normal, models: { plan: model("planner") } });
	const session = await r.open(r.manager);
	await r.begin(session);
	const first = r.manager.getLeafId();
	assert.ok(first);
	assert.equal(r.requests.at(-1), "base");
	const other = session.modelRuntime.getModel("scout", "m");
	assert.ok(other);
	await session.setModel(other);
	await session.prompt("Continuar en la otra rama con otro modelo base");
	await session.waitForIdle();
	const second = r.manager.getLeafId();
	assert.ok(second && second !== first);
	assert.equal(r.requests.at(-1), "scout");
	const before = r.requests.length;
	assert.equal((await session.navigateTree(first)).cancelled, false);
	await session.prompt("Retomar la rama del modelo base original");
	await session.waitForIdle();
	const restored = r.requests.slice(before);
	assert.ok(restored.length && restored.every(provider => provider === "base"), `${restored}: ${r.notices.join(" | ")}`);
	const beforeSecond = r.requests.length;
	assert.equal((await session.navigateTree(second)).cancelled, false);
	await session.prompt("Retomar la otra rama");
	await session.waitForIdle();
	const secondRestored = r.requests.slice(beforeSecond);
	assert.ok(secondRestored.length && secondRestored.every(provider => provider === "scout"), `${secondRestored}: ${r.notices.join(" | ")}`);
});

test("Pi real: en la TUI el orquestador del perfil de la sesión es el modelo y el effort del chat; sin TUI manda el modelo de Pi", async t => {
	const r = await runtime(t, undefined, true);
	await modelProfileStore(agentDir(r.home)).saveCatalog({ version: 1, defaultProfile: "Chat", profiles: [{ name: "Chat", orchestrator: { ...model("planner"), thinking: "high" }, models: {} }] });
	const headless = await r.open(r.manager);
	assert.equal(headless.model?.provider, "base", "print, json o rpc: quien lanza el proceso elige el modelo");
	assert.deepEqual(r.notices.filter(notice => /Perfil Chat/.test(notice)), []);
	const session = await r.restore("tui");
	assert.equal(session.model?.provider, "planner"); assert.equal(session.thinkingLevel, "high");
	assert.deepEqual(r.notices.filter(notice => /Perfil Chat/.test(notice)), ["Perfil Chat: el chat usa planner/m · high."]);
	await session.prompt("hola");
	assert.deepEqual(r.requests, ["planner"]); assert.deepEqual(r.efforts, ["planner:high"], "el chat ya conversa con el orquestador y su effort");
});

test("Pi real: al soltar un trabajo, elegir otro orquestador mueve también el base de las etapas sin asignación", async t => {
	// Explorar no tiene celda ni hay orquestador fijado: usa el base, que es el modelo que tenía el chat.
	const r = await runtime(t, { name: "Sólo verifica", models: { verify: model("planner") } });
	const session = await r.open(r.manager, "tui");
	await r.begin(session);
	assert.equal(r.requests.at(-1), "base");
	await session.prompt("/omi-work stop"); await session.waitForIdle();
	assert.equal(session.model?.provider, "base", "al soltar el trabajo el chat vuelve a su modelo");
	// La persona asigna un orquestador en la tabla. El chat pasa a él y el base lo sigue: sin eso, un trabajo
	// cuyo base dejó de existir no se podría destrabar.
	await modelProfileStore(agentDir(r.home)).saveCatalog({ version: 1, defaultProfile: "Chat", profiles: [{ name: "Chat", orchestrator: model("scout"), models: {} }] });
	const again = await r.restore("tui");
	assert.equal(again.model?.provider, "scout");
	const before = r.requests.length;
	await again.prompt(`/omi-work begin ${issueDevelopmentTicket({ kind: "start", sessionFile: r.manager.getSessionFile()!, issue: 42 })}`);
	for (let i = 0; r.requests.length === before && i < 300; i++) await new Promise(resolve => setTimeout(resolve, 10));
	await again.waitForIdle();
	assert.equal(r.requests.at(-1), "scout", `el trabajo retomado usa el orquestador nuevo como base\n${r.notices.join("\n")}`);
});

test("Pi real: sin perfil no se cambia la selección de sesión", async t => {
	const r = await runtime(t);
	const session = await r.open(r.manager);
	await r.begin(session);
	assert.equal(session.model?.provider, "base");
	assert.ok(r.requests.length && r.requests.every(provider => provider === "base"));
});

test("Pi real: un trabajo con perfil fijado cuyo archivo desapareció falla cerrado en lugar de usar el base", async t => {
	const r = await runtime(t, normal);
	r.steps.push(toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3));
	const first = await r.open(r.manager);
	await r.begin(first);
	first.dispose();
	const dir = join(agentDir(r.home), "development-model-profiles");
	for (const name of await readdir(dir)) if (name.startsWith("work-")) await rm(join(dir, name));
	const second = await r.restore();
	const before = r.requests.length;
	await second.prompt("Continuar planificación");
	assert.equal(r.requests.length, before);
	assert.match(r.notices.join(" | "), /perfil fijado/i);
});

test("Pi real: la marca de perfil fijado vale aunque la rama activa sea anterior a ella", async t => {
	const r = await runtime(t, normal);
	r.steps.push(toolCall("read", { path: "value.cjs" }, 1), toolCall("omi_workflow", { action: "explored", exploration: explored }, 2), toolCall("omi_workflow", { action: "inferences", inferences: [] }, 3));
	const first = await r.open(r.manager);
	await r.begin(first);
	first.dispose();
	const mark = r.manager.getEntries().find(e => e.type === "custom" && e.customType === "omi-development-profile-pinned");
	assert.ok(mark?.parentId, "el arranque deja la marca");
	const dir = join(agentDir(r.home), "development-model-profiles");
	for (const name of await readdir(dir)) if (name.startsWith("work-")) await rm(join(dir, name));
	const reopened = SessionManager.open(r.manager.getSessionFile()!);
	reopened.branch(mark.parentId);
	const second = await r.open(reopened);
	const before = r.requests.length;
	await second.prompt("Continuar desde una rama anterior a la marca");
	assert.equal(r.requests.length, before);
	assert.match(r.notices.join(" | "), /perfil fijado/i);
});
