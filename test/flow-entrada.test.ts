import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { parseFlowRequest } from "../src/flow/request.ts";
import { readFlowState } from "../src/flow/state.ts";
import { busyLines, clock } from "../src/tui/flow/busy.ts";
import { drive, flowFile, flowFixture, until, type Fixture } from "./helpers/flow.ts";

// #145: el link de un issue vale como #N, el step que pedís no pregunta y el flujo corriendo toma la pantalla.
const plain = { fg: (_color: string, value: string) => value } as unknown as Parameters<typeof busyLines>[0];
const open = (f: Fixture) => f.panels.filter((p) => p.open);
const errors = (f: Fixture) => f.notes.filter((n) => n.type === "error").map((n) => n.message);
const created = (f: Fixture) => f.world.calls.filter((args) => args[0] === "issue" && args[1] === "create").length;

test("flow_entrada: el link de un issue se lee como #N, con sus variantes; el de un PR falla y un texto con un link es un pedido", () => {
	const link = "https://github.com/chichex/omi-code/issues/143";
	assert.deepEqual(parseFlowRequest(link), { issue: 143, repo: "chichex/omi-code" });
	// También con lo que queda pegado al copiarlo de una oración, de Slack o de Markdown.
	for (const variant of [`${link}/`, `${link}#issuecomment-1`, `${link}?x=1`, "http://www.github.com/Chichex/OMI-Code/issues/143", "github.com/chichex/omi-code/issues/143", `${link}.`, `${link},`, `<${link}>`, `(${link})`, `${link}).`, "#143.", `[#143](${link})`, `[el issue](${link}).`]) {
		assert.equal((parseFlowRequest(`  ${variant}  `) as { issue: number }).issue, 143, variant);
	}
	assert.deepEqual(parseFlowRequest("#42"), { issue: 42 }); assert.deepEqual(parseFlowRequest("42"), { issue: 42 });
	assert.equal(parseFlowRequest("   "), undefined);
	assert.throws(() => parseFlowRequest("https://github.com/chichex/omi-code/pull/142/files"), /PR #142: \/omi-flow toma issues/);
	assert.deepEqual(parseFlowRequest(`arreglá lo de ${link}`), { text: `arreglá lo de ${link}` });
	assert.deepEqual(parseFlowRequest("https://example.com/issues/1"), { text: "https://example.com/issues/1" });
	// Un link de GitHub solo que no es de un issue no se vuelve el título de un issue nuevo.
	for (const other of [`${link}abc`, "https://github.com/chichex/omi-code/blob/main/README.md", `<${link}|issue>`, `ver[#143](${link})`]) assert.throws(() => parseFlowRequest(other), /No reconozco .* como el link de un issue/, other);
});

test("flow_entrada: /omi-flow con el link del issue lo toma sin crear otro; con el flujo creado, el link lo retoma", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("https://github.com/test/repo/issues/42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.deepEqual(errors(f), []);
	assert.equal(created(f), 0, "no crea un issue con el link de título");
	assert.match(f.sent[0]!.content, /El valor tiene que ser 2/, "el Implementador recibe el pedido del issue, no el link");
	await d.command("stop");
	await d.command("HTTPS://www.GitHub.com/Test/Repo/issues/42/#issuecomment-1");
	await until(() => f.sent.length === 2, "lo retoma");
	assert.equal(created(f), 0);
});

test("flow_entrada: un link de otro repo o de un PR no crea ni retoma nada y dice por qué; un texto con un link sí es un pedido", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({}, { auto: false }) });
	const d = drive(f);
	await d.command("https://github.com/otro/repo/issues/42");
	assert.match(errors(f).at(-1)!, /El link es de otro\/repo, y OMI Flow trabaja en test\/repo/);
	await d.command("https://github.com/test/repo/pull/7");
	assert.match(errors(f).at(-1)!, /El link es del PR #7: \/omi-flow toma issues/);
	assert.equal(await d.state(), undefined, "no arrancó nada");
	assert.equal(created(f), 0);
	// Con el flujo pausado antes del PR, el link de otro repo tampoco lo retoma.
	f.session.answers.push("No");
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "paused", "la pausa antes del PR");
	await d.command("https://github.com/otro/repo/issues/42");
	assert.match(errors(f).at(-1)!, /otro\/repo/);
	assert.equal((await d.state())!.status, "paused");
	await d.command("https://github.com/test/repo/issues/42");
	await until(async () => (await d.state())?.status === "done", "el PR");
	assert.equal(f.selects.length, 1, "retomarlo con el link es pedirlo: no vuelve a preguntar");
	await d.command("arreglá lo de https://github.com/test/repo/issues/42");
	await until(() => f.sent.length === 2, "el flujo del pedido");
	assert.equal(f.world.issues.get(43)!.title, "arreglá lo de https://github.com/test/repo/issues/42");
	assert.ok(await readFlowState(join(f.root, ".git"), 43));
});

test("flow_entrada: el panel tapa el editor mientras OMI corre el setup y con el Implementador; las teclas comunes no hacen nada, c anota y Esc pausa", async (t) => {
	const setup = `node -e "setTimeout(() => {}, 2500)"`;
	const f = await flowFixture(t, { flow: flowFile({ setup: [setup] }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	const panel = open(f).at(-1)!;
	assert.match(panel.text(), /^[◐◓◑◒] Analizando · Flow #42 · implementation\n {2}node -e .* \(1 de 2\) · 0:0\d\n {2}Esc pausa · c comenta$/);
	assert.equal(f.flows.at(-1)?.busy, true, "el workspace sabe que el panel tiene la pantalla");
	const notes = f.notes.length;
	panel.press("x"); panel.press("\r");
	assert.equal(f.notes.length, notes, "una tecla común no llega a ningún lado");
	assert.equal(open(f).length, 1);
	await until(() => panel.text().includes("· 0:01"), "el reloj corre");
	f.session.inputs.push("usá zod");
	panel.press("c");
	await until(async () => (await d.state())!.indications.length === 1, "la indicación anotada");
	assert.match(f.notes.at(-1)!.message, /^Anotado para el flujo #42: le llega al próximo step/);
	await until(() => open(f).length === 1, "el panel vuelve después de la pregunta");
	assert.match(open(f)[0]!.text(), /\(1 de 2\) · 0:0[1-2]/, "la pregunta no reinicia el reloj de lo que sigue corriendo");
	await until(() => f.sent.length === 1, "el arranque del Implementador");
	assert.match(f.sent[0]!.content, /- usá zod/);
	assert.match(open(f).at(-1)!.text(), /^[◐◓◑◒] Implementador trabajando · Flow #42 · intento 1 de 3 · 0:0\d\n {2}Esc pausa · c comenta$/);
	// Con el turno en curso, la indicación le llega al Implementador ahí mismo.
	let aborted = false;
	Object.assign(f.ctx as unknown as Record<string, unknown>, { isIdle: () => false, abort: () => { aborted = true; } });
	f.session.inputs.push("y agregá un test");
	open(f).at(-1)!.press("c");
	await until(() => f.userMessages.length === 1, "la indicación al Implementador");
	assert.deepEqual(f.userMessages[0], { content: "Indicación de la persona para el flujo: y agregá un test", deliverAs: "steer" });
	await until(() => open(f).length === 1, "el panel vuelve");
	// Un segundo Esc, o una c, mientras se guarda la pausa no llegan a ningún lado: el panel ya se bajó.
	const last = open(f).at(-1)!, inputs = f.session.inputs.length;
	last.press("\x1b"); last.press("\x1b"); last.press("c");
	assert.equal(last.open, false, "Esc baja el panel enseguida");
	await until(async () => (await d.state())?.status === "paused", "Esc pausa");
	assert.equal(f.notes.filter((n) => /pausado: Pausado con Esc/.test(n.message)).length, 1, "pausa una sola vez");
	assert.equal(f.session.inputs.length, inputs, "la c no abrió el campo");
	assert.equal(aborted, true, "corta el turno del Implementador");
	assert.equal((await d.state())!.reason, "Pausado con Esc");
	assert.equal(open(f).length, 0, "pausado, vuelve el editor");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), (await d.state())!.worktree, "sigue en el worktree, como al pausar");
	(f.ctx as unknown as { isIdle: () => boolean }).isIdle = () => true;
	await d.settle(true);
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"], "al terminar el turno vuelven las tools de la persona");
});

test("flow_entrada: Esc corta la espera de un reintento de GitHub que se ve en el panel", async (t) => {
	let interrupted = false;
	const f = await flowFixture(t, { flow: flowFile(), ci: { sleep: (ms, signal) => new Promise<void>((_resolve, reject) => {
		assert.equal(ms, 5000);
		signal.addEventListener("abort", () => { interrupted = true; reject(signal.reason); }, { once: true });
	}) } });
	const lists = () => f.world.calls.filter(([area, verb]) => area === "pr" && verb === "list");
	f.world.failCall = ([area, verb]) => area === "pr" && verb === "list" ? "gh: HTTP 503" : undefined;
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(() => open(f).some((p) => p.text().includes("GitHub respondió 503, reintento en 5 s")), "el aviso de GitHub");
	open(f).at(-1)!.press("\x1b");
	await d.reached("paused");
	assert.equal(interrupted, true);
	assert.equal(lists().length, 1);
	assert.equal((await d.state())!.reason, "Pausado con Esc");
	assert.equal(f.notes.filter(({ message }) => message.includes("pausado: Pausado con Esc")).length, 1);
	assert.deepEqual(open(f), []);
	assert.doesNotMatch(f.statuses.at(-1) ?? "", /reintento/);
});

test("flow_entrada: el aviso de reintento conserva el reloj del paso cuando no hay texto de trabajo", async (t) => {
	const realNow = Date.now.bind(Date);
	let jump = 0, reads = 0, before = "", during = "", after = "";
	const f = await flowFixture(t, { flow: flowFile(), ci: { sleep: async (ms) => {
		during = open(f).at(-1)!.text();
		jump += ms;
	} } });
	t.mock.method(Date, "now", () => realNow() + jump);
	f.world.failCall = ([area, verb]) => {
		if (area !== "issue" || verb !== "view") return undefined;
		if (++reads === 2) {
			// La primera lectura fue en el arranque; durante disambiguation ya corre el reloj del panel.
			jump += 5000;
			before = open(f).at(-1)!.text();
			return "HTTP 503";
		}
		if (reads === 3) after = open(f).at(-1)!.text();
		return undefined;
	};
	await drive(f).command("#42");
	await until(() => f.sent.length === 1, "el arranque del Implementador");
	const elapsed = (text: string) => {
		const match = /· (\d+):(\d{2})$/m.exec(text);
		assert.ok(match, text);
		return Number(match[1]) * 60 + Number(match[2]);
	};
	assert.match(before, /disambiguation · \d+:\d{2}/);
	assert.match(during, /GitHub respondió 503, reintento en 5 s/);
	assert.match(after, /disambiguation · \d+:\d{2}/);
	assert.ok(elapsed(before) >= 5 && elapsed(during) >= elapsed(before));
	assert.ok(elapsed(after) >= elapsed(during) + 5);
});

test("flow_entrada: «Esc pausa» va en el título de la pregunta sólo en la TUI: Herdr y los clientes RPC lo copian y ahí Esc no es una tecla de la pregunta", async (t) => {
	for (const mode of ["tui", "rpc"]) {
		const f = await flowFixture(t, { flow: flowFile({}, { auto: false }) });
		(f.ctx as unknown as { mode: string }).mode = mode;
		f.session.answers.push("Sí");
		const d = drive(f);
		await d.command("#42");
		await until(() => f.sent.length === 1, "el arranque");
		await d.call("write", { path: "value.txt", content: "2\n" });
		await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
		await d.settle();
		await until(async () => (await d.state())?.status === "done", `el PR (${mode})`);
		assert.equal(f.selects.length, 1, mode);
		assert.match(f.selects[0]!.title, /^PR draft · issue #42\n[^\n]*\n¿Abro el PR draft\?/, mode);
		assert.equal(f.selects[0]!.title.endsWith("\nEsc pausa"), mode === "tui", `${mode}: ${f.selects[0]!.title}`);
		assert.deepEqual(f.selects[0]!.options, ["Sí", "No"], mode);
	}
});

test("flow_entrada: una confirmación baja el panel mientras pregunta y lo vuelve a subir; al terminar no queda panel", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({}, { auto: false }) });
	const d = drive(f);
	const shownWhileAsking: number[] = [];
	const ui = (f.ctx as unknown as { ui: ExtensionContext["ui"] }).ui;
	const select = ui.select.bind(ui);
	Object.assign(ui, { select: (title: string, options: string[]) => { shownWhileAsking.push(open(f).length); return select(title, options); } });
	f.session.answers.push("Sí");
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.equal(open(f).length, 1);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el PR");
	assert.deepEqual(shownWhileAsking, [0], "la pregunta de pr se ve sin el panel");
	assert.ok(f.prompts.some((p) => p.startsWith("select: PR draft · issue #42")), `la pregunta es el diálogo de afuera, con su título, y no queda anidada en el panel: ${f.prompts.join(" | ")}`);
	assert.ok(f.panels.length >= 2, "el panel volvió después de la pregunta");
	assert.equal(open(f).length, 0, "terminado, no queda panel");
	assert.equal(f.flows.at(-1), undefined);
});

test("flow_entrada: si la pausa con Esc no se puede guardar, la sesión suelta el flujo como /omi-flow stop y el panel no vuelve", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [`node -e "setTimeout(() => {}, 1500)"`] }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	const worktree = (await d.state())!.worktree;
	await rm(join(f.root, ".git", "omi", "flow", "42.json"));
	open(f).at(-1)!.press("\x1b");
	await until(() => errors(f).length === 1, "el aviso");
	assert.match(errors(f)[0]!, /^No se pudo guardar la pausa del flujo #42: .*La sesión lo soltó y volvió al repo principal, como con \/omi-flow stop/);
	await until(() => f.flows.at(-1) === undefined, "la sesión suelta el flujo");
	assert.equal(open(f).length, 0, "vuelve el editor");
	assert.notEqual(f.link.root({ sessionManager: f.ctx.sessionManager }), worktree, "la sesión volvió al repo principal");
});

test("flow_entrada: una indicación escrita con c mientras el flujo sale de la sesión no se pierde sin aviso", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [`node -e "setTimeout(() => {}, 1500)"`] }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	let type!: (text: string) => void;
	f.session.inputs.push(new Promise((resolve) => { type = resolve; }));
	open(f).at(-1)!.press("c");
	await until(() => f.prompts.at(-1) === "input: Tu indicación para el flujo", "el campo abierto");
	await d.command("stop");
	type("usá zod");
	await until(() => f.notes.some((n) => n.type === "warning" && n.message.includes("no anoté «usá zod»")), "el aviso");
	assert.equal((await d.state())!.indications.length, 0);
	assert.equal(open(f).length, 0);
});

test("flow_entrada: /omi-flow es el sí de un step sólo si la pausa salió de su pregunta; el sí que ya dio no se vuelve a pedir", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ auto: false, setup: [`node -e "setTimeout(() => {}, 1500)"`] }, { auto: false }) });
	const d = drive(f);
	const paused = async (reason: string) => { await until(async () => (await d.state())?.status === "paused", reason); assert.equal((await d.state())!.reason, reason); };
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el setup");
	assert.equal(f.selects.length, 0, "lo pedido no pregunta");
	assert.equal((await d.state())!.approved, "implementation", "y el sí queda guardado");
	// Esc durante el setup: retomar no vuelve a preguntar «¿Implemento el pedido?».
	open(f).at(-1)!.press("\x1b");
	await paused("Pausado con Esc");
	await d.command("");
	await until(() => f.sent.length === 1, "el Implementador");
	assert.equal(f.selects.length, 0);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	// Esc antes de que pr llegue a preguntar: nadie vio «¿Abro el PR draft?», así que retomar pregunta.
	open(f).at(-1)!.press("\x1b");
	await paused("Pausado con Esc");
	await d.settle();
	f.session.answers.push("No");
	await d.command("");
	await until(() => f.selects.length === 1, "la pregunta de pr");
	assert.match(f.selects[0]!.title, /^PR draft · issue #42/);
	await paused("Pausado por la persona");
	// Pausó en la pregunta: retomar es el sí.
	await d.command("");
	await until(async () => (await d.state())?.status === "done", "el PR");
	assert.equal(f.selects.length, 1);
	assert.equal(f.world.pulls.length, 1);
});

test("flow_entrada: una confirmación del flujo espera a que se cierre el campo de c: no le saca el foco ni queda anidada", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({}, { auto: false }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el Implementador");
	let type!: (text: string) => void;
	f.session.inputs.push(new Promise((resolve) => { type = resolve; }));
	open(f).at(-1)!.press("c");
	await until(() => f.prompts.at(-1) === "input: Tu indicación para el flujo", "el campo abierto");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	f.session.answers.push("Sí");
	await d.settle();
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(f.selects.length, 0, "«¿Abro el PR draft?» espera en la fila");
	type("usá zod");
	await until(async () => (await d.state())?.status === "done", "el PR");
	assert.ok(f.prompts.some((p) => p.startsWith("select: PR draft · issue #42")), `la pregunta es el diálogo de afuera: ${f.prompts.join(" | ")}`);
	assert.deepEqual((await d.state())!.indications.map((i) => i.text), ["usá zod"]);
});

test("flow_entrada: omi_flow_done no cierra el step si la persona dejó una indicación mientras corrían los gates", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el Implementador");
	await d.call("write", { path: "value.txt", content: "2\n" });
	const ctx = f.ctx as unknown as { hasPendingMessages: () => boolean };
	ctx.hasPendingMessages = () => true;
	const held = await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	assert.match(held.text, /te dejó una indicación mientras corrían: te llega ahora/);
	const state = (await d.state())!;
	assert.deepEqual([state.step, state.commit, state.attempts], ["implementation", undefined, 0], "no commitea ni gasta un intento");
	ctx.hasPendingMessages = () => false;
	assert.match((await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." })).text, /^Gates en verde/);
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el PR");
});

test("flow_entrada: si el flujo termina justo mientras Esc lo pausa, la sesión lo suelta como al terminar", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el Implementador");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	// Esc con el guardado que termina el flujo en curso (el del PR, el último step): la pausa queda en la fila detrás de él.
	f.world.onNow = () => {
		if (f.world.pulls.length !== 1) return;
		delete f.world.onNow;
		open(f).at(-1)!.press("\x1b");
	};
	await d.settle();
	await until(() => f.flows.at(-1) === undefined && f.notes.some((n) => /PR draft listo/.test(n.message)), "la sesión suelta el flujo terminado");
	assert.equal((await d.state())!.status, "done");
	assert.ok(!f.notes.some((n) => /pausado: Pausado con Esc/.test(n.message)), "no avisa una pausa que no quedó");
	assert.notEqual(f.link.root({ sessionManager: f.ctx.sessionManager }), (await d.state())!.worktree, "volvió al repo principal");
});

test("flow_entrada: el panel dice qué corre y desde cuándo, y se corta al ancho", () => {
	assert.equal(clock(42_000), "0:42"); assert.equal(clock(72_500), "1:12"); assert.equal(clock(3_725_000), "1:02:05");
	assert.deepEqual(busyLines(plain, { issue: 143, step: "merge", implementing: false, since: 0 }, 5000, 0, 80), ["◐ Analizando · Flow #143 · merge · 0:05", "  Esc pausa · c comenta"]);
	const narrow = busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm test (2 de 3)" }, 42_000, 0, 20);
	assert.ok(narrow.every((line) => visibleWidth(line) <= 20), narrow.join("|"));
	assert.match(busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm\x1b[31m\ntest" }, 0, 0, 80)[1]!, /^ {2}npm\S* test · 0:00$/, "un salto de línea no parte el panel");
	assert.doesNotMatch(busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm\x1b[31m test" }, 0, 0, 80)[1]!, /\x1b/, "el texto de un comando no mete controles");
});
