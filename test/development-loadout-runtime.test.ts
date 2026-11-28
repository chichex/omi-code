// Pi real (#47): cada request deja en el transcript las tools que declaró, y retomar, recargar o moverse
// en el árbol restaura las últimas. Con el harness activo ésas son las restringidas, no las de la persona.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, parseArgs, SessionManager, SettingsManager, type AgentSession, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { codemodeDefaultExtension } from "../src/tui/defaults.ts";
import { updateWorkflow } from "../src/harness/store.ts";
import { developmentHarnessExtension } from "../src/tui/development.ts";
import { MAX_IDLE_CONTINUATIONS } from "../src/tui/development-continue.ts";
import { LOADOUT_ENTRY } from "../src/tui/development-loadout.ts";
import { issueDevelopmentTicket } from "../src/tui/development-tickets.ts";
import { developmentFixture } from "./helpers/development.ts";
import { completion } from "./helpers/foreign-config.ts";
import { testIo } from "./helpers/io.ts";

const sorted = (names: readonly string[]) => [...names].sort();
// Las que el harness quita y la persona tiene que recuperar al salir.
const WITHHELD = ["bash", "edit", "write", "codemode"];

async function harnessRuntime(t: TestContext) {
	const f = await developmentFixture(t);
	// Las tools que declaró cada request al modelo.
	const requests: string[][] = []; const bodies: string[] = [];
	const server = createServer((request, response) => {
		let body = ""; request.on("data", (chunk: Buffer) => { body += chunk.toString("utf8"); });
		request.on("end", () => {
			bodies.push(body); requests.push(((JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? []).map((tool) => tool.function.name));
			response.writeHead(200, { "content-type": "text/event-stream" }); response.end(completion());
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const agentDir = join(f.home, ".omi/agent"); await mkdir(agentDir, { recursive: true });
	await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api: "openai-completions", apiKey: "x", models: [{ id: "m" }] } } }));
	const notices: string[] = [];
	// Los selectores que abrió OMI, con cuántos requests al modelo había al abrirse; choose responde por la persona.
	const dialogs: { title: string; options: string[]; requests: number }[] = [];
	const answers = { choose: (_title: string, _options: string[]): string | undefined => undefined };
	const ui = {
		select: async (title: string, options: string[]) => { dialogs.push({ title, options, requests: requests.length }); return answers.choose(title, options); }, confirm: async () => true, input: async () => undefined, editor: async () => undefined, custom: async () => undefined, notify: (message: string) => { notices.push(message); },
		onTerminalInput: () => () => {}, setStatus: () => {}, setWorkingMessage: () => {}, setWorkingVisible: () => {}, setWorkingIndicator: () => {}, setHiddenThinkingLabel: () => {}, setWidget: () => {}, setFooter: () => {}, setHeader: () => {}, setTitle: () => {},
		pasteToEditor: () => {}, setEditorText: () => {}, getEditorText: () => "", addAutocompleteProvider: () => {}, setEditorComponent: () => {}, getEditorComponent: () => undefined,
		getAllThemes: () => [], getTheme: () => undefined, setTheme: () => ({ success: false }), getToolsExpanded: () => false, setToolsExpanded: () => {},
	} as unknown as ExtensionUIContext;
	// Como `omi`: los flags llegan a Pi y a las extensiones; codemode es el builtin de Pi y OMI lo activa por defecto.
	const open = async (manager: SessionManager, args: string[] = [], settings: { extensions?: readonly string[] } = {}): Promise<AgentSession> => {
		const cwd = f.checkout.root; const settingsManager = SettingsManager.inMemory({ defaultProvider: "mock", defaultModel: "m", ...(settings.extensions ? { extensions: [...settings.extensions] } : {}) });
		const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
			extensionFactories: [{ name: "codemode", factory: createCodemodeExtension(), builtin: true, replaceable: true }, await codemodeDefaultExtension(args), developmentHarnessExtension(testIo({ homeDir: f.home, cwd }), args, { runner: f.runner })] });
		await resourceLoader.reload();
		const cli = parseArgs(args);
		// Como main() de Pi: --no-tools es "all" y --no-builtin-tools, "builtin".
		const noTools = cli.noTools ? "all" as const : cli.noBuiltinTools ? "builtin" as const : undefined;
		const { session } = await createAgentSession({ cwd, agentDir, resourceLoader, settingsManager, sessionManager: manager, ...(cli.tools ? { tools: cli.tools } : {}), ...(cli.excludeTools ? { excludeTools: cli.excludeTools } : {}), ...(noTools ? { noTools } : {}) });
		t.after(() => session.dispose());
		await session.bindExtensions({ uiContext: ui });
		return session;
	};
	// El comando despacha un request aparte (el arranque del harness): se espera a que termine.
	// count: los requests que dispara el mensaje. Al arrancar el harness, este modelo sólo contesta «ok»
	// en Explorar: OMI retoma el turno MAX_IDLE_CONTINUATIONS veces y frena.
	const run = async (session: AgentSession, text: string, count = 1) => {
		const expected = requests.length + count; await session.prompt(text);
		for (let tries = 0; requests.length < expected && tries < 500; tries++) await new Promise((resolve) => setTimeout(resolve, 10));
		await session.waitForIdle(); assert.equal(requests.length, expected, `sin request: ${notices.join(" | ")}`);
	};
	const begin = async (session: AgentSession) => {
		const first = requests.length;
		await run(session, `/omi-work begin ${issueDevelopmentTicket({ kind: "start", sessionFile: f.manager.getSessionFile()!, issue: 42 })}`, 1 + MAX_IDLE_CONTINUATIONS);
		// Precondición del bug: Pi declaró al modelo, y guardó en el transcript, el loadout restringido; también al retomar.
		for (const request of requests.slice(first)) for (const name of WITHHELD) assert.ok(!request.includes(name), `el harness declaró ${name}`);
	};
	const stop = async (session: AgentSession) => { await session.prompt("/omi-work stop"); assert.match(notices.at(-1) ?? "", /Sin harness activo/); };
	const resume = () => open(SessionManager.open(f.manager.getSessionFile()!));
	return { f, requests, bodies, notices, dialogs, answers, open, run, begin, stop, resume };
}

async function started(t: TestContext) {
	const r = await harnessRuntime(t);
	const first = await r.open(r.f.manager); const normal = first.getActiveToolNames();
	for (const name of ["read", ...WITHHELD]) assert.ok(normal.includes(name), `el chat normal ofrece ${name}`);
	await r.begin(first);
	return { ...r, first, normal };
}

test("harness real · retomar con el harness activo y salir devuelve las tools de la persona", { timeout: 30000 }, async (t) => {
	const r = await started(t); r.first.dispose();
	const resumed = await r.resume();
	await r.stop(resumed);
	assert.deepEqual(sorted(resumed.getActiveToolNames()), sorted(r.normal));
});

test("harness real · /reload con el harness activo y salir devuelve las tools de la persona", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.first.reload();
	await r.stop(r.first);
	assert.deepEqual(sorted(r.first.getActiveToolNames()), sorted(r.normal));
});

test("harness real · después de salir, /reload conserva las tools que la persona cambió", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.stop(r.first);
	const chosen = r.normal.filter((name) => name !== "edit"); r.first.setActiveToolsByName(chosen);
	await r.first.reload();
	assert.deepEqual(sorted(r.first.getActiveToolNames()), sorted(chosen));
});

test("harness real · salir, cerrar antes de otro request y retomar no vuelve al loadout restringido", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.stop(r.first); assert.deepEqual(sorted(r.first.getActiveToolNames()), sorted(r.normal));
	r.first.dispose();
	const resumed = await r.resume();
	assert.deepEqual(sorted(resumed.getActiveToolNames()), sorted(r.normal));
});

test("harness real · volver por el árbol a la rama del harness y salir devuelve las tools de la persona", { timeout: 30000 }, async (t) => {
	const r = await harnessRuntime(t);
	const session = await r.open(r.f.manager); const normal = session.getActiveToolNames();
	await r.run(session, "hola"); const beforeHarness = r.f.manager.getLeafId()!;
	await r.begin(session); const harnessLeaf = r.f.manager.getLeafId()!;
	await session.navigateTree(beforeHarness);
	assert.deepEqual(sorted(session.getActiveToolNames()), sorted(normal), "antes del harness, las de la persona");
	await session.navigateTree(harnessLeaf);
	assert.ok(!session.getActiveToolNames().includes("bash"), "la rama del harness vuelve a restringir");
	await r.stop(session);
	assert.deepEqual(sorted(session.getActiveToolNames()), sorted(normal));
});

test("harness real · salir, un request normal y retomar conserva lo que la persona eligió después", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.stop(r.first);
	const chosen = r.normal.filter((name) => name !== "edit"); r.first.setActiveToolsByName(chosen);
	await r.run(r.first, "hola"); r.first.dispose();
	const resumed = await r.resume();
	assert.deepEqual(sorted(resumed.getActiveToolNames()), sorted(chosen));
});

test("harness real · moverse por el árbol a una rama con otro loadout deja el de esa rama", { timeout: 30000 }, async (t) => {
	const r = await harnessRuntime(t);
	const session = await r.open(r.f.manager); const normal = session.getActiveToolNames();
	// Declarar primero todas: Pi activa al restaurar las tools de extensión que la rama nunca mencionó.
	await r.run(session, "hola"); session.setActiveToolsByName(["read"]); await r.run(session, "sólo leer"); const readOnly = r.f.manager.getLeafId()!;
	session.setActiveToolsByName(normal); await r.begin(session);
	await session.navigateTree(readOnly);
	assert.deepEqual(session.getActiveToolNames(), ["read"]);
});

test("harness real · moverse por el árbol a antes del primer request devuelve las tools de la persona", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	// Sin loadout en esa rama Pi conserva las tools actuales, que son las restringidas.
	const request = r.f.manager.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user")!;
	await r.first.navigateTree(request.id);
	assert.deepEqual(sorted(r.first.getActiveToolNames()), sorted(r.normal));
});

test("harness real · retomar con otra lista explícita de --tools y salir deja la nueva", { timeout: 30000 }, async (t) => {
	const r = await harnessRuntime(t);
	const first = await r.open(r.f.manager, ["--tools", "read,bash"]); await r.begin(first); first.dispose();
	const resumed = await r.open(SessionManager.open(r.f.manager.getSessionFile()!), ["--tools", "read,bash,edit"]);
	await r.stop(resumed);
	assert.deepEqual(sorted(resumed.getActiveToolNames()), ["bash", "edit", "read"]);
});

test("harness real · una entrada de loadout inválida no se aplica: quedan las tools que restauró Pi", { timeout: 30000 }, async (t) => {
	const r = await started(t); r.first.dispose();
	SessionManager.open(r.f.manager.getSessionFile()!).appendCustomEntry(LOADOUT_ENTRY, { tools: "bash", selection: 1 });
	const resumed = await r.resume();
	await r.stop(resumed);
	assert.ok(resumed.getActiveToolNames().includes("read"));
	for (const name of ["bash", "edit", "write"]) assert.ok(!resumed.getActiveToolNames().includes(name), `no se inventa ${name}`);
});

test("harness real · salir de un harness bloqueado al retomar devuelve las tools de la persona", { timeout: 30000 }, async (t) => {
	const r = await started(t); r.first.dispose();
	// Otra ventana avanzó el trabajo: esta rama queda atrasada y el harness, bloqueado.
	await updateWorkflow(r.f.checkout, 42, (await r.f.state()).revision, (saved) => ({ ...saved!, revision: saved!.revision + 1 }));
	const resumed = await r.resume();
	assert.ok(r.notices.some((notice) => notice.includes("avanzó en otra rama")), "el harness quedó bloqueado");
	assert.ok(!resumed.getActiveToolNames().includes("bash"), "bloqueado, sigue restringido");
	await r.stop(resumed);
	assert.deepEqual(sorted(resumed.getActiveToolNames()), sorted(r.normal));
});

// Lo que la persona elige al volver a abrir prevalece sobre lo guardado, con las reglas de Pi.
for (const [label, args, settings, expected] of [
	["--tools read,bash", ["--tools", "read,bash"], {}, (_normal: string[]) => ["read", "bash"]],
	["--tools -codemode", ["--tools", "-codemode"], {}, (normal: string[]) => normal.filter((name) => name !== "codemode")],
	["--tools +grep", ["--tools", "+grep"], {}, (normal: string[]) => [...normal, "grep"]],
	["--exclude-tools edit", ["--exclude-tools", "edit"], {}, (normal: string[]) => normal.filter((name) => name !== "edit")],
	// Sin builtins sólo quedan las tools de extensión activas por defecto; OMI tampoco suma codemode.
	["--no-builtin-tools", ["--no-builtin-tools"], {}, (_normal: string[]) => ["omi_work_begin"]],
	["extensions: -builtin:codemode", [], { extensions: ["-builtin:codemode"] }, (normal: string[]) => normal.filter((name) => name !== "codemode")],
] as const) test(`harness real · retomar con ${label} y salir respeta la nueva selección`, { timeout: 30000 }, async (t) => {
	const r = await started(t); r.first.dispose();
	const resumed = await r.open(SessionManager.open(r.f.manager.getSessionFile()!), [...args], settings);
	await r.stop(resumed);
	assert.deepEqual(sorted(resumed.getActiveToolNames()), sorted(expected([...r.normal])));
});

test("harness real · si el modelo corta en Explorar, Pi vuelve a llamarlo con el aviso de OMI dos veces y frena", { timeout: 30000 }, async (t) => {
	const r = await harnessRuntime(t);
	const session = await r.open(r.f.manager);
	await r.begin(session);
	const harness = r.bodies.slice(-1 - MAX_IDLE_CONTINUATIONS);
	assert.doesNotMatch(harness[0]!, /nadie lo pausó/);
	for (const body of harness.slice(1)) assert.match(body, /El trabajo #42 sigue en «Explorar» y nadie lo pausó/);
	assert.ok(r.notices.some((notice) => /cortó dos veces sin avanzar el trabajo #42/.test(notice)));
	// Un mensaje de la persona renueva el tope: otra respuesta y dos vueltas más.
	await r.run(session, "seguí explorando", 1 + MAX_IDLE_CONTINUATIONS);
});

// Pedido del dueño (2026-11-28), tras #102. Pi espera al handler de input antes de llamar al modelo
// (AgentSession._preparePrompt): el diálogo se responde antes del request y el mensaje llega con el estado ya decidido.
test("harness real · con el trabajo pausado, el mensaje de la persona espera el diálogo; Reanudar llega al modelo con el trabajo reanudado", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.first.prompt("/omi-work pause"); assert.equal((await r.f.state()).status, "paused");
	const before = r.requests.length; r.answers.choose = (_title, options) => options.find((option) => option === "Reanudar");
	await r.run(r.first, "ya tenés el acceso, seguí");
	assert.deepEqual(r.dialogs.map((d) => [d.title, d.options, d.requests]), [["El trabajo #42 está pausado: Pausado por la persona. ¿Reanudar?", ["Reanudar", "Seguir pausado"], before]], "ningún request antes de la respuesta");
	assert.match(r.bodies[before]!, /ya tenés el acceso, seguí/);
	// Como /omi-work resume: en Explorar sin exploración el reducer lo deja esperando eso, ya no pausado.
	assert.match(r.bodies[before]!, /estado waiting/); assert.doesNotMatch(r.bodies[before]!, /estado paused/);
	const state = await r.f.state(); assert.equal(state.status, "waiting"); assert.equal(state.blockedReason, "Falta explorar el repositorio");
});

test("harness real · con el trabajo pausado, Seguir pausado manda el mensaje igual y el trabajo no se reanuda", { timeout: 30000 }, async (t) => {
	const r = await started(t);
	await r.first.prompt("/omi-work pause");
	const before = r.requests.length; r.answers.choose = (_title, options) => options.find((option) => option === "Seguir pausado");
	await r.run(r.first, "¿qué te falta?");
	assert.equal(r.dialogs.length, 1); assert.equal(r.dialogs[0]!.requests, before);
	assert.match(r.bodies[before]!, /¿qué te falta\?/); assert.match(r.bodies[before]!, /estado paused/);
	assert.equal((await r.f.state()).status, "paused");
});
