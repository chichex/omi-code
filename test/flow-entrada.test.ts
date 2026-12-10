import assert from "node:assert/strict";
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
	for (const variant of [`${link}/`, `${link}#issuecomment-1`, `${link}?x=1`, "http://www.github.com/Chichex/OMI-Code/issues/143", "github.com/chichex/omi-code/issues/143"]) {
		assert.equal((parseFlowRequest(`  ${variant}  `) as { issue: number }).issue, 143, variant);
	}
	assert.deepEqual(parseFlowRequest("#42"), { issue: 42 }); assert.deepEqual(parseFlowRequest("42"), { issue: 42 });
	assert.equal(parseFlowRequest("   "), undefined);
	assert.throws(() => parseFlowRequest("https://github.com/chichex/omi-code/pull/142/files"), /PR #142: \/omi-flow toma issues/);
	assert.deepEqual(parseFlowRequest(`arreglá lo de ${link}`), { text: `arreglá lo de ${link}` });
	assert.deepEqual(parseFlowRequest("https://example.com/issues/1"), { text: "https://example.com/issues/1" });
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
	f.session.answers.push("Pausar");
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
	open(f).at(-1)!.press("\x1b");
	await until(async () => (await d.state())?.status === "paused", "Esc pausa");
	assert.equal(aborted, true, "corta el turno del Implementador");
	assert.equal((await d.state())!.reason, "Pausado con Esc");
	assert.equal(open(f).length, 0, "pausado, vuelve el editor");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), (await d.state())!.worktree, "sigue en el worktree, como al pausar");
	(f.ctx as unknown as { isIdle: () => boolean }).isIdle = () => true;
	await d.settle(true);
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"], "al terminar el turno vuelven las tools de la persona");
});

test("flow_entrada: una confirmación baja el panel mientras pregunta y lo vuelve a subir; al terminar no queda panel", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({}, { auto: false }) });
	const d = drive(f);
	const shownWhileAsking: number[] = [];
	const ui = (f.ctx as unknown as { ui: ExtensionContext["ui"] }).ui;
	const select = ui.select.bind(ui);
	Object.assign(ui, { select: (title: string, options: string[]) => { shownWhileAsking.push(open(f).length); return select(title, options); } });
	f.session.answers.push("Seguir");
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.equal(open(f).length, 1);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el PR");
	assert.deepEqual(shownWhileAsking, [0], "la pregunta de pr se ve sin el panel");
	assert.ok(f.panels.length >= 2, "el panel volvió después de la pregunta");
	assert.equal(open(f).length, 0, "terminado, no queda panel");
	assert.equal(f.flows.at(-1), undefined);
});

test("flow_entrada: el panel dice qué corre y desde cuándo, y se corta al ancho", () => {
	assert.equal(clock(42_000), "0:42"); assert.equal(clock(72_500), "1:12"); assert.equal(clock(3_725_000), "1:02:05");
	assert.deepEqual(busyLines(plain, { issue: 143, step: "merge", implementing: false, since: 0 }, 5000, 0, 80), ["◐ Analizando · Flow #143 · merge · 0:05", "  Esc pausa · c comenta"]);
	const narrow = busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm test (2 de 3)" }, 42_000, 0, 20);
	assert.ok(narrow.every((line) => visibleWidth(line) <= 20), narrow.join("|"));
	assert.match(busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm\x1b[31m\ntest" }, 0, 0, 80)[1]!, /^ {2}npm\S* test · 0:00$/, "un salto de línea no parte el panel");
	assert.doesNotMatch(busyLines(plain, { issue: 143, step: "implementation", implementing: false, since: 0, work: "npm\x1b[31m test" }, 0, 0, 80)[1]!, /\x1b/, "el texto de un comando no mete controles");
});
