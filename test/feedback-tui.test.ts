import assert from "node:assert/strict";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { FeedbackGateway } from "../src/feedback/gateway.ts";
import { reserveFeedbackAttempt, type FeedbackReservation } from "../src/feedback/ledger.ts";
import { feedbackExtension } from "../src/tui/feedback.ts";
import { launchTui } from "../src/tui/launch.ts";
import { tempDir, testIo } from "./helpers/io.ts";
import { answerCustom, KEYS } from "./helpers/questions.ts";

const url = "https://github.com/chichex/omi-code/issues/123";
const text = "OMI sigue fallando al ejecutar comandos!";
type Event = (event: unknown, ctx: ExtensionCommandContext) => unknown;
function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
	return { promise, resolve, reject };
}

async function fixture(options: { offline?: boolean; mode?: string; hasUI?: boolean; unconfigured?: boolean; publish?: FeedbackGateway["publish"]; consentDialog?: Promise<void>; reserve?: () => Promise<FeedbackReservation>; keys?: string[] } = {}) {
	const events = new Map<string, Event>();
	let command: RegisteredCommand["handler"] | undefined;
	let reserved = 0;
	const sent: unknown[] = [];
	const notes: string[] = [];
	const screens: string[] = [];
	const ctx = { mode: options.mode ?? "tui", hasUI: options.hasUI ?? true, isIdle: () => true, hasPendingMessages: () => false,
		cwd: "/other/workspace", ui: { theme: undefined,
			notify: (message: string) => { notes.push(message); },
			custom: async (factory: Parameters<typeof answerCustom>[0]) => {
				if (options.consentDialog) await options.consentDialog;
				const result = await answerCustom(factory, () => options.keys ?? ["2", KEYS.enter, KEYS.enter]);
				screens.push(...result.screens); return result.value;
			},
		} } as unknown as ExtensionCommandContext;
	const gateway: FeedbackGateway = { async publish(category, signal) {
		sent.push(category);
		return options.publish ? options.publish(category, signal) : url;
	} };
	await feedbackExtension("/omi/agent", options.offline ?? false, {
		...(options.unconfigured ? {} : { gateway }),
		reserve: async () => { reserved++; return options.reserve ? options.reserve() : "reserved"; },
	}).factory({
		on(name: string, handler: Event) { events.set(name, handler); return () => {}; },
		registerCommand(name: string, options: RegisteredCommand) { assert.equal(name, "omi-feedback"); command = options.handler; },
		registerTool() { assert.fail("feedback must not be an agent tool"); },
	} as unknown as ExtensionAPI);
	assert.ok(command);
	const handler = command;
	const emit = (type: string, event = {}) => events.get(type)?.({ type, ...event }, ctx);
	emit("session_start");
	return { run: (arg: string) => handler(arg, ctx), emit, input: (value = text, source = "interactive") => emit("input", { text: value, source }), notes, screens, sent,
		reserved: () => reserved };
}

test("loaded as an OMI builtin, even in classic mode", async t => {
	const homeDir = await tempDir(t);
	await launchTui([], testIo({ homeDir, env: { OMI_TUI: "classic" } }), { piMain: async (_args, options) => {
		assert.ok(options.extensionFactories?.some(item => typeof item !== "function" && item.name === "omi-feedback"));
	} });
});

test("defaults to off, only explicit TUI consent enables a category without taking over the chat", async () => {
	const app = await fixture();
	assert.equal(app.input(), undefined);
	await setImmediate();
	assert.equal(app.screens.length, 0);
	assert.equal(app.reserved(), 0);
	await app.run("activar");
	assert.match(app.screens.join("\n"), /chichex\/omi-code/);
	assert.match(app.screens.join("\n"), /(?:público|cualquiera)/i);
	assert.match(app.screens.join("\n"), /identidad de servicio/);
	assert.match(app.screens.join("\n"), /no tu cuenta de GitHub/);
	const copy = (app.screens[0] ?? "").replace(/\s+/g, " ");
	assert.match(copy, /OMI sólo envía una categoría al receptor oficial/);
	assert.match(copy, /El reporte no incluye mensajes, código, rutas, datos personales ni credenciales/);
	assert.match(copy, /El receptor y su proveedor de infraestructura pueden ver la IP de conexión y otros metadatos de red/);
	assert.deepEqual(app.sent, []);
	app.input(text, "extension");
	app.input(`${text}\n/home/ana/private.ts ghp_example ana@example.com`);
	assert.equal(app.input(), undefined);
	await setImmediate();
	assert.deepEqual(app.sent, ["commands"]);
	assert.equal(app.reserved(), 1);
	assert.ok(app.notes.some(note => note.includes(url)));
	app.emit("session_start", { reason: "resume" });
	app.input(); await setImmediate();
	assert.equal(app.sent.length, 1);
});

test("decline, Esc, offline, headless and RPC never create a report", async () => {
	for (const options of [{ keys: [KEYS.enter] }, { keys: ["1", KEYS.enter] }, { keys: [KEYS.esc] }, { offline: true }, { mode: "rpc" }, { mode: "print", hasUI: false }, { mode: "json", hasUI: false }]) {
		const app = await fixture(options);
		await app.run("activar"); app.input(); await setImmediate();
		assert.deepEqual(app.sent, [], JSON.stringify(options));
		assert.equal(app.reserved(), 0);
		if (!options.keys) assert.equal(app.screens.length, 0);
	}
});

test("without a configured official receiver activation does not prompt or reserve anything", async () => {
	const app = await fixture({ unconfigured: true });
	await app.run("activar"); app.input(); await setImmediate();
	assert.equal(app.screens.length, 0);
	assert.equal(app.reserved(), 0);
	assert.match(app.notes.join("\n"), /no disponible.*receptor oficial/);
});

test("status distinguishes an unusable ledger from quota without interrupting the chat", async t => {
	const agentDir = await realpath(await tempDir(t));
	const dir = join(agentDir, "feedback");
	await mkdir(dir, { mode: 0o700 });
	await writeFile(join(dir, "attempts.json"), "private ledger contents", { mode: 0o600 });
	const usingLedger = async (path: string) => {
		let completed = deferred<void>();
		const app = await fixture({ async reserve() {
			try { return await reserveFeedbackAttempt(path, "commands", Date.now()); }
			finally { completed.resolve(); }
		} });
		await app.run("activar");
		return { ...app, async attempt() {
			completed = deferred<void>();
			assert.equal(app.input(), undefined);
			await completed.promise;
			await setImmediate();
		} };
	};
	const broken = await usingLedger(agentDir);
	const initial = broken.notes.length;
	await broken.attempt();
	assert.equal(broken.notes.length, initial);
	assert.deepEqual(broken.sent, []);
	await broken.run("");
	assert.match(broken.notes.at(-1) ?? "", /registro local de feedback no disponible/i);
	assert.doesNotMatch(broken.notes.at(-1) ?? "", /private ledger contents|attempts\.json/);
	await broken.run("desactivar");
	await broken.run("");
	assert.doesNotMatch(broken.notes.at(-1) ?? "", /registro local/i);

	const healthy = await usingLedger(await realpath(await tempDir(t)));
	await healthy.attempt();
	await healthy.attempt();
	await healthy.run("");
	assert.doesNotMatch(healthy.notes.at(-1) ?? "", /registro local/i);
	assert.deepEqual(healthy.sent, ["commands"]);
});

test("revocation invalidates pending consent and prevents a reserved attempt from reaching the receiver", async () => {
	const dialog = deferred<void>();
	const app1 = await fixture({ consentDialog: dialog.promise });
	const enable = app1.run("activar");
	await app1.run("desactivar"); dialog.resolve(); await enable;
	assert.ok(app1.notes.every(note => !/^Feedback público activado/.test(note)));
	app1.input(); await setImmediate(); assert.equal(app1.reserved(), 0);

	const reservation = deferred<FeedbackReservation>();
	const app2 = await fixture({ reserve: () => reservation.promise });
	await app2.run("activar"); app2.input();
	await app2.run("desactivar"); reservation.resolve("reserved"); await setImmediate();
	app2.input(); await setImmediate();
	assert.equal(app2.reserved(), 1);
	assert.deepEqual(app2.sent, []);
});

test("navigation and revocation abort active delivery and suppress late success", async () => {
	for (const reset of ["desactivar", "session_before_tree", "session_before_switch", "session_shutdown"]) {
		const response = deferred<string>();
		let delivery: AbortSignal | undefined;
		const app = await fixture({ publish(_category, signal) { delivery = signal; return response.promise; } });
		await app.run("activar"); app.input(); await setImmediate();
		assert.ok(delivery && !delivery.aborted);
		if (reset === "desactivar") await app.run(reset); else app.emit(reset);
		assert.equal(delivery.aborted, true);
		response.resolve(url); await setImmediate();
		app.input(); await setImmediate();
		assert.ok(app.notes.every(note => !note.includes(url)));
		assert.equal(app.sent.length, 1);
	}
});

test("repeated real tool errors and isolated reporting failures leave the chat unchanged", async () => {
	const response = deferred<string>();
	const app = await fixture({ publish: () => response.promise });
	await app.run("activar");
	app.input("Editá esto"); app.emit("agent_start");
	for (let i = 0; i < 2; i++) app.emit("tool_execution_end", { toolName: "edit", isError: true, durationMs: 2, result: "/home/ana/secret.txt ghp_example" });
	app.emit("agent_settled", { aborted: false });
	assert.equal(app.input("Esto sigue fallando!"), undefined);
	assert.equal(app.input(), undefined, "no queuing while an attempt is pending");
	await setImmediate();
	assert.deepEqual(app.sent, ["editing"]);
	response.reject(new Error("raw ghp_example at /home/ana/secret.txt"));
	await setImmediate();
	assert.match(app.notes.join("\n"), /no se confirmó/i);
	assert.doesNotMatch(app.notes.join("\n"), /ghp_example|secret\.txt/);
	assert.equal(app.reserved(), 1);
});
