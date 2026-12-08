import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionCommandContext, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { PROFILE_EDIT_EVENT } from "../src/tui/development-profile-view.ts";
import { workspaceExtension } from "../src/tui/workspace/index.ts";
import { holdSessionSwitch } from "../src/tui/development-tickets.ts";
import { tempDir, testIo } from "./helpers/io.ts";

const base: Model<Api> = { id: "model", name: "Model", provider: "test", api: "anthropic-messages", baseUrl: "https://example.invalid", reasoning: false, input: ["text"], contextWindow: 200000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };

async function harness(home: string, options: { authenticated?: boolean; busy?: boolean; args?: string[]; trusted?: boolean; pending?: boolean; sessionFile?: string } = {}) {
	const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
	const commands = new Map<string, { handler: (args?: string, ctx?: ExtensionCommandContext) => Promise<void> }>();
	const selections: Model<Api>[] = []; const thinking: string[] = []; const notifications: string[] = []; const emitted: { name: string; event: unknown }[] = [];
	const scoped = { ...base, id: "scoped", name: "Scoped model" }; let pickerCount = 0;
	let terminalInput: ((data: string) => { consume?: boolean } | undefined) | undefined;
	const context = {
		mode: "tui", cwd: home, model: base, scopedModels: [{ model: scoped }], thinkingLevel: "off",
		isIdle: () => !options.busy, isProjectTrusted: () => options.trusted ?? false, hasPendingMessages: () => options.pending ?? false,
		sessionManager: { getBranch: () => [], getSessionFile: () => options.sessionFile },
		getContextUsage: () => ({ tokens: 1000, contextWindow: 200000, percent: .5 }),
		modelRegistry: { getAvailable: () => { throw new Error("No enumerar fuera de --models"); }, hasConfiguredAuth: () => options.authenticated !== false },
		ui: {
			getTheme: () => undefined, setHeader() {}, setFooter() {}, setWidget() {}, getEditorComponent: () => () => undefined,
			onTerminalInput: (handler: typeof terminalInput) => { terminalInput = handler; return () => { terminalInput = undefined; }; }, notify: (message: string) => notifications.push(message),
			// Ningún comando de estos tests debería abrir un modal propio: se cuenta para afirmarlo.
			custom: async () => { pickerCount++; return undefined; },
		},
	} as unknown as ExtensionContext;
	const extension: InlineExtension = workspaceExtension(testIo({ homeDir: home, cwd: home, env: {} }), options.args ?? ["--offline"]);
	if (typeof extension === "function") throw new Error("expected named extension");
	await extension.factory({
		events: { on: () => () => {}, emit(name: string, event: unknown) { emitted.push({ name, event }); } },
		on: (name: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => { handlers.set(name, handler); },
		registerCommand: (name: string, command: { handler: (args?: string, ctx?: ExtensionCommandContext) => Promise<void> }) => { commands.set(name, command); },
		registerMarkdownTransformer() {},
		getSettings: () => ({}), setModel: async (model: Model<Api>) => { selections.push(model); return options.authenticated !== false; },
		setThinkingLevel: (level: string) => thinking.push(level),
	} as never);
	await handlers.get("session_start")?.({}, context);
	return { commands, selections, thinking, notifications, edits: () => emitted.filter((item) => item.name === PROFILE_EDIT_EVENT).map((item) => item.event), main: () => commands.get("omi-main")!.handler("", context as ExtensionCommandContext), pickerCount: () => pickerCount, input: (data: string) => terminalInput?.(data), stop: async () => { await handlers.get("session_shutdown")?.({}, context); } };
}

// #133: sin Progreso, Ctrl+6 ya no es de OMI y le llega a Pi.
test("workspace_las vistas usan Control 1–5 con CSI-u y modifyOtherKeys, sin interceptar Ctrl+6, números ni Option", async (t) => {
	const ui = await harness(await tempDir(t)); t.after(ui.stop);
	for (const code of [49, 50, 51, 52, 53]) {
		assert.deepEqual(ui.input(`\x1b[${code};5u`), { consume: true });
		assert.deepEqual(ui.input(`\x1b[27;5;${code}~`), { consume: true });
	}
	assert.equal(ui.input("\x1b[54;5u"), undefined); assert.equal(ui.input("\x1b[27;5;54~"), undefined);
	for (const input of ["1", "2", "3", "4", "5", "6", "p", "P", "¡", "™", "£", "¢", "\x1b1", "\x1b2", "\x1b3", "\x1b4", "\x1b5", "\x1b6", "\x01", "\x00"]) assert.equal(ui.input(input), undefined);
});

// El modelo de la sesión es el orquestador de su perfil: /omi-model ya no elige un modelo, pide la tabla de perfiles a su extensión.
test("workspace_/omi-model pide la tabla de perfiles con los favoritos del selector y no cambia el modelo por su cuenta", async (t) => {
	const home = await tempDir(t), ui = await harness(home, { sessionFile: `${home}/sesion.jsonl` }); t.after(ui.stop);
	await ui.commands.get("omi-model")!.handler();
	assert.deepEqual(ui.edits(), [{ sessionFile: `${home}/sesion.jsonl`, favorites: [] }]);
	assert.deepEqual(ui.selections, [], "no llama a setModel: eso lo decide el perfil"); assert.deepEqual(ui.thinking, []); assert.equal(ui.pickerCount(), 0, "no abre un selector propio");
});

test("workspace_/omi-model también sirve en una sesión sin archivo: el pedido viaja con sessionFile null", async (t) => {
	const ui = await harness(await tempDir(t), { args: ["--offline", "--no-session"] }); t.after(ui.stop);
	await ui.commands.get("omi-model")!.handler();
	assert.deepEqual(ui.edits(), [{ sessionFile: null, favorites: [] }]);
});

test("workspace_no registra /omi-triage: empezar o retomar un issue es del harness de desarrollo", async (t) => {
	const ui = await harness(await tempDir(t), { args: [], trusted: true }); t.after(ui.stop);
	assert.ok(!ui.commands.has("omi-triage")); assert.ok(ui.commands.has("omi-main"));
});

test("workspace_main exige confianza, reposo y sesión persistente antes de cambiar de workspace", async (t) => {
	const cases: [Parameters<typeof harness>[1], RegExp][] = [
		[{}, /confianza/], [{ trusted: true, busy: true }, /termine/], [{ trusted: true, pending: true }, /termine/],
		[{ trusted: true, args: ["--no-session"] }, /persistente/], [{ trusted: true }, /repositorio Git/],
	];
	for (const [options, expected] of cases) {
		const ui = await harness(await tempDir(t), options);
		try { await ui.main(); assert.match(ui.notifications.join("\n"), expected); assert.equal(ui.pickerCount(), 0); }
		finally { await ui.stop(); }
	}
});

test("workspace_con un turno activo /omi-model no toca el modelo: el harness decide si abre la tabla", async (t) => {
	const ui = await harness(await tempDir(t), { busy: true }); t.after(ui.stop);
	await ui.commands.get("omi-model")!.handler(); assert.equal(ui.selections.length, 0); assert.equal(ui.pickerCount(), 0);
});

test("workspace_main no compite con un arranque de trabajo en curso", async (t) => {
	const release = holdSessionSwitch("arranque de trabajo")!; t.after(release);
	const ui = await harness(await tempDir(t), { trusted: true }); t.after(ui.stop);
	await ui.main();
	assert.match(ui.notifications.join("\n"), /arranque de trabajo en curso/); assert.doesNotMatch(ui.notifications.join("\n"), /repositorio Git/);
});
