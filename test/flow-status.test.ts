import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import { busyStatus } from "../src/tui/flow/busy.ts";
import { FlowStatus } from "../src/tui/flow/status.ts";
import { drive, fakeTerminal, flowFile, flowFixture, until, type FakeTerminal, type Fixture } from "./helpers/flow.ts";

// #153: mientras el flujo trabaja sin un turno del modelo, Pi reporta `done` y rex mostraba la pestaña terminada. El panel del
// flujo reporta `working` por la terminal; lo de Pi se anota y vuelve al terminar, porque su reporter no repite lo último.
const app = "omi";
const done: ProgramStatus = { state: "done", app, message: "sesión" };
const open = (f: Fixture) => f.panels.filter((p) => p.open);
const setup = `node -e "setTimeout(() => {}, 1500)"`;

/** El reporter de Pi (ProgramStatusReporter): no repite lo último que reportó, y escribe por `terminal.setProgramStatus`. */
function piReporter(terminal: FakeTerminal): (status: ProgramStatus) => void {
	let last: string | undefined;
	return (status) => { const key = JSON.stringify(status); if (key === last) return; last = key; terminal.setProgramStatus(status); };
}

test("flow_status: rex ve working con lo que corre; una pregunta es blocked, un turno del modelo es de Pi y al terminar queda lo último de Pi", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [setup] }, { auto: false }) });
	const d = drive(f), pi = piReporter(f.terminal), reports = f.terminal.reports, original = f.terminal.setProgramStatus;
	// Como Pi: una pregunta es blocked con la primera línea de su título, y al cerrarse Pi vuelve a lo suyo.
	const ui = (f.ctx as unknown as { ui: ExtensionContext["ui"] }).ui;
	const select = ui.select.bind(ui);
	Object.assign(ui, { select: async (title: string, options: string[]) => {
		pi({ state: "blocked", app, kind: "question", message: title.split("\n")[0]! });
		try { return await select(title, options); } finally { pi(done); }
	} });
	f.session.answers.push("Sí");
	// Antes del flujo Pi terminó un turno: rex tiene la pestaña en Done.
	pi(done);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	assert.deepEqual([reports.at(-1)!.state, reports.at(-1)!.app], ["working", app]);
	assert.match(reports.at(-1)!.message!, /^Flow #42 · node -e .* \(1 de 2\)$/, "dice lo mismo que el panel");

	// El turno del Implementador es de Pi: se ve lo suyo.
	await until(() => f.sent.length === 1, "el Implementador");
	const turn: ProgramStatus = { state: "working", app, message: "sesión" };
	pi(turn);
	assert.deepEqual(reports.at(-1), turn);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	// El turno termina con el flujo todavía trabajando (gates, push, PR): Pi dice done y rex no lo ve.
	pi(done);
	assert.equal(reports.at(-1)!.state, "working");
	assert.match(reports.at(-1)!.message!, /^Flow #42 · /);
	await d.settle();

	await until(async () => (await d.state())?.status === "done", "el PR");
	await until(() => f.flows.at(-1) === undefined && reports.at(-1)?.state === "done", "el flujo terminó y rex vuelve a lo de Pi");
	assert.deepEqual(reports.at(-1), done, "queda lo último que reportó Pi, que no lo repitió");
	assert.deepEqual(reports.filter((r, i) => r.state !== reports[i - 1]?.state).map((r) => r.state), ["done", "working", "blocked", "working", "done"],
		"done sólo antes y después: ni en el medio del flujo ni entre la pregunta y el panel que vuelve");
	const asking = reports.find((r) => r.state === "blocked")!;
	assert.deepEqual([asking.kind, asking.message], ["question", "PR draft · issue #42"], "la pregunta del flujo es blocked, con su título");
	assert.equal(open(f).length, 0);
	assert.equal(f.terminal.setProgramStatus, original, "la terminal vuelve a ser la de Pi");
});

test("flow_status: Esc pausa el flujo y rex vuelve a lo de Pi; lo que reporte Pi después le llega directo", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [setup] }) });
	const d = drive(f), pi = piReporter(f.terminal), reports = f.terminal.reports, original = f.terminal.setProgramStatus;
	pi(done);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	assert.equal(reports.at(-1)!.state, "working");
	open(f).at(-1)!.press("\x1b");
	await until(async () => (await d.state())?.status === "paused" && reports.at(-1)?.state === "done", "Esc pausa y rex vuelve a lo de Pi");
	assert.deepEqual(reports.at(-1), done, "pausado, rex vuelve a lo de Pi");
	assert.equal(f.terminal.setProgramStatus, original);
	assert.deepEqual(reports.filter((r, i) => r.state !== reports[i - 1]?.state).map((r) => r.state), ["done", "working", "done"]);
	const idle: ProgramStatus = { state: "idle", app };
	pi(idle);
	assert.deepEqual(reports.at(-1), idle, "ya no se interpone");
});

test("flow_status: /omi-flow stop con el panel arriba no deja a rex en working", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [setup] }) });
	const d = drive(f), pi = piReporter(f.terminal), reports = f.terminal.reports;
	pi(done);
	await d.command("#42");
	await until(() => open(f).some((p) => p.text().includes("(1 de 2)")), "el panel con el setup");
	await d.command("stop");
	await until(() => f.flows.at(-1) === undefined && reports.at(-1)?.state === "done", "rex vuelve a lo de Pi");
	assert.equal(open(f).length, 0);
});

test("flow_status: sin terminal que acepte el estado (otro TUI) no hace nada", () => {
	const status = new FlowStatus(), bare = {} as Terminal;
	assert.doesNotThrow(() => { status.engage(undefined, "Flow #1 · x"); status.engage(bare, "Flow #1 · x"); status.update("Flow #1 · y"); status.release(); });
	assert.deepEqual(Object.keys(bare), [], "no le agrega nada");
});

test("flow_status: working mientras OMI trabaja; lo de Pi se ve si es una pregunta o un turno suyo; al soltar vuelve lo último de Pi aunque no lo repita", () => {
	const rex = fakeTerminal(), pi = piReporter(rex), status = new FlowStatus(), terminal = rex as unknown as Terminal;
	pi(done);
	status.engage(terminal, "Flow #150 · npm test (1 de 3)");
	assert.deepEqual(rex.reports.at(-1), { state: "working", app, message: "Flow #150 · npm test (1 de 3)" });
	status.update("Flow #150 · npm test (3 de 3)");
	assert.equal(rex.reports.at(-1)!.message, "Flow #150 · npm test (3 de 3)");
	const written = rex.reports.length;
	status.update("Flow #150 · npm test (3 de 3)");
	assert.equal(rex.reports.length, written, "lo que no cambió no se vuelve a escribir");
	// Un turno del modelo: es de Pi, y cuando termina el flujo sigue trabajando.
	const turn: ProgramStatus = { state: "working", app, message: "sesión" };
	pi(turn);
	assert.deepEqual(rex.reports.at(-1), turn);
	pi(done);
	assert.deepEqual(rex.reports.at(-1), { state: "working", app, message: "Flow #150 · npm test (3 de 3)" });
	// Un error del turno tampoco se ve mientras el flujo sigue: lo decide el flujo al pausarse.
	pi({ state: "error", app, message: "falló" });
	assert.equal(rex.reports.at(-1)!.state, "working");
	// Una pregunta es blocked, con su tipo y su título.
	const asking: ProgramStatus = { state: "blocked", app, kind: "question", message: "¿Abro el PR draft?" };
	pi(asking);
	assert.deepEqual(rex.reports.at(-1), asking);
	pi(done);
	assert.equal(rex.reports.at(-1)!.state, "working");
	status.release();
	assert.deepEqual(rex.reports.at(-1), done);
	status.update("Flow #150 · otra"); // suelto: ya no escribe
	assert.deepEqual(rex.reports.at(-1), done);
	// Pi no repite lo que ya reportó: soltar tiene que escribir su último estado igual.
	status.engage(terminal, "Flow #150 · merge");
	assert.equal(rex.reports.at(-1)!.state, "working");
	status.release();
	assert.deepEqual(rex.reports.at(-1), done);
	assert.deepEqual(rex.programStatus, done);
});

test("flow_status: sin nada reportado por Pi, soltar quita el estado; una terminal de clase recupera su método", () => {
	class Rex {
		reports: ProgramStatus[] = [];
		programStatus: unknown;
		setProgramStatus(status: ProgramStatus): void { this.programStatus = status.state === "clear" ? undefined : status; this.reports.push(status); }
	}
	const status = new FlowStatus();
	for (const seed of [undefined, { state: "bogus" }, null, "done"]) {
		const rex = new Rex(), terminal = rex as unknown as Terminal;
		rex.programStatus = seed;
		status.engage(terminal, "Flow #150 · merge");
		assert.deepEqual(rex.reports, [{ state: "working", message: "Flow #150 · merge" }], `${JSON.stringify(seed)}: sin app, que no se sabe`);
		assert.equal(Object.hasOwn(rex, "setProgramStatus"), true, "interceptada mientras trabaja");
		status.release();
		assert.deepEqual(rex.reports.at(-1), { state: "clear" }, JSON.stringify(seed));
		assert.equal(rex.programStatus, undefined);
		assert.equal(Object.hasOwn(rex, "setProgramStatus"), false, "el método vuelve a ser el de la clase");
		assert.equal(rex.setProgramStatus, Rex.prototype.setProgramStatus);
	}
});

test("flow_status: el panel dice a rex lo mismo que a la persona, en una línea y sin controles", () => {
	const view = { issue: 150, step: "implementation", implementing: false, since: 0 };
	assert.equal(busyStatus({ ...view, work: "npm test (3 de 3)" }), "Flow #150 · npm test (3 de 3)");
	assert.equal(busyStatus({ ...view, step: "merge" }), "Flow #150 · merge");
	assert.equal(busyStatus({ ...view, implementing: true, attempt: "intento 1 de 3" }), "Flow #150 · Implementador · intento 1 de 3");
	assert.equal(busyStatus({ ...view, implementing: true }), "Flow #150 · Implementador");
	const messy = busyStatus({ ...view, work: "  npm\x1b[31m\n test\t(1 de 3)  " });
	assert.doesNotMatch(messy, /[\x00-\x1f\x7f]/);
	assert.match(messy, /^Flow #150 · npm\S* test \(1 de 3\)$/);
	assert.equal(busyStatus({ ...view, work: " \n " }), "Flow #150 · implementation", "sin texto, el step");
});
