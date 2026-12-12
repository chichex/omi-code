import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readFlowState } from "../src/flow/state.ts";
import { drive, flowFile, flowFixture, load, until } from "./helpers/flow.ts";

// #133 Fase 1, «Listo cuando»: cerrar OMI a mitad de implementation y volver con /omi-flow #N sigue donde estaba, sin
// abrir otro PR. Y lo que pide la persona: confirmaciones, el pedido en texto y lo que escribe mientras corre.
test("flow_fase1: cerrar OMI a mitad de implementation y volver con /omi-flow #42 sigue donde estaba", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [`node -e "require('fs').appendFileSync('setup.count','x')"`] }) });
	const first = drive(f);
	await first.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	await first.call("write", { path: "value.txt", content: "2\n" });
	await first.emit("session_shutdown", {});
	const closed = (await first.state())!;
	assert.equal(closed.status, "paused"); assert.equal(closed.stage, "working");
	// OMI se abre de nuevo sobre la misma sesión.
	const reopened = await load(f), second = drive(f, reopened);
	await second.emit("session_start", { reason: "resume" });
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), closed.worktree, "la sesión vuelve a atarse al worktree");
	assert.deepEqual(reopened.active(), ["read", "bash", "edit", "write"], "pausado, el chat tiene sus tools");
	await second.command("#42");
	await until(() => f.sent.length === 2, "el Implementador retoma");
	assert.match(f.sent[1]!.content, /retomás el intento 1 de 3/);
	assert.equal(await readFile(join(closed.worktree, "setup.count"), "utf8"), "x", "el setup no se repite");
	assert.equal(await readFile(join(closed.worktree, "value.txt"), "utf8"), "2\n", "lo hecho sigue en el worktree");
	await second.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await second.settle();
	await until(async () => (await second.state())?.status === "done", "el PR draft");
	assert.equal(f.world.pulls.length, 1);
});

test("flow_fase1: si el PR ya se abrió antes de un corte, al retomar lo reusa en vez de abrir otro", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const first = drive(f);
	await first.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	await first.call("write", { path: "value.txt", content: "2\n" });
	await first.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	// Se corta antes de que el flujo guarde el PR: GitHub ya lo tiene.
	await first.emit("session_shutdown", {});
	const state = (await first.state())!;
	assert.equal(state.step, "pr");
	f.git(state.worktree, "push", "-q", "origin", `HEAD:refs/heads/${state.branch}`);
	f.world.pulls.push({ number: 7, head: state.branch, title: "fix: value vale 2", body: "", state: "OPEN" });
	const reopened = await load(f), second = drive(f, reopened);
	await second.emit("session_start", { reason: "resume" });
	await second.command("");
	await until(async () => (await second.state())?.status === "done", "el flujo termina");
	assert.equal(f.world.pulls.length, 1, "no abrió otro PR");
	assert.equal((await second.state())!.pr!.number, 7);
	assert.ok(!f.world.calls.some((args) => args[0] === "pr" && args[1] === "create"));
});

test("flow_fase1: con auto en false, el step que pedís con /omi-flow no pregunta; el siguiente pide Sí o No, y retomarlo no vuelve a preguntar", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ auto: false }, { auto: false }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.equal(f.selects.length, 0, "implementation lo pediste vos (#145): no pregunta «¿Implemento el pedido?»");
	await d.call("write", { path: "value.txt", content: "2\n" });
	f.session.answers.push("No");
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "paused", "la pausa antes del PR");
	assert.deepEqual(f.selects[0]!.options, ["Sí", "No"], "antes del PR no hay Sí, con una indicación");
	assert.match(f.selects[0]!.title, /¿Abro el PR draft\?\nEsc pausa$/);
	assert.equal(f.world.pulls.length, 0);
	await d.command("");
	await until(async () => (await d.state())?.status === "done", "el PR draft");
	assert.equal(f.selects.length, 1, "retomar con /omi-flow es pedirlo: no vuelve a preguntar");
	assert.equal(f.world.pulls.length, 1);
});

test("flow_fase1: /omi-flow <pedido> crea el issue con el texto y arranca", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("Que value valga 2\nsin romper nada");
	await until(() => f.sent.length === 1, "el arranque");
	const created = f.world.issues.get(43)!;
	assert.equal(created.title, "Que value valga 2"); assert.match(created.body, /sin romper nada/);
	const state = await readFlowState(join(f.root, ".git"), 43);
	assert.equal(state?.branch, "omi/43-que-value-valga-2");
});

test("flow_fase1: mientras OMI corre el setup se ve en el chat y en el pie, y lo que la persona escribe queda como indicación", async (t) => {
	const setup = `node -e "setTimeout(() => {}, 1500)"`;
	const f = await flowFixture(t, { flow: flowFile({ setup: [setup] }) });
	const d = drive(f);
	await d.command("#42");
	// El setup y los gates de base tardan: antes no se veía nada y el flujo parecía trabado.
	await until(() => f.notes.some((n) => n.message.includes(`${setup} (1 de 2)`)), "el setup a la vista en el chat");
	assert.match(f.notes.at(-1)!.message, /^Flujo #42 · antes de pasarle el turno al Implementador corro el setup y los gates sobre la base/);
	assert.equal(f.flows.at(-1)?.work, `${setup} (1 de 2)`, "el pie no dice «Listo»");
	assert.match(f.flows.at(-1)!.worktree, /omi-42$/);
	const handled = await d.emit("input", { text: "usá zod", source: "interactive" });
	assert.deepEqual(handled, { action: "handled" });
	assert.match(f.notes.at(-1)!.message, /^Anotado para el flujo #42: .* OMI sigue con lo suyo: node -e/);
	await until(() => f.sent.length === 1, "el arranque");
	assert.ok(f.notes.some((n) => n.message.includes("(2 de 2)")), "el gate de base también se ve");
	assert.equal(f.flows.at(-1)?.work, undefined, "con el Implementador, OMI ya no corre nada");
	assert.match(f.sent[0]!.content, /- usá zod/);
	const steer = await d.emit("input", { text: "y agregá un test", source: "interactive", streamingBehavior: "steer" });
	assert.deepEqual(steer, { action: "transform", text: "Indicación de la persona para el flujo: y agregá un test" });
});

test("flow_fase1: el prompt usa la ruta del worktree; /omi-flow stop vuelve al repo principal y #N lo retoma", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	const event = { systemPromptOptions: { cwd: f.root, sections: {} as Record<string, string> } };
	await d.emit("before_agent_start", event);
	const state = (await d.state())!;
	assert.equal(event.systemPromptOptions.cwd, state.worktree);
	assert.match(event.systemPromptOptions.sections.omi_flow!, /Sos el Implementador/);
	await d.command("stop");
	assert.equal((await d.state())!.status, "paused");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined);
	assert.deepEqual(f.session.entries.at(-1)!.data, { issue: 42, commonDir: join(f.root, ".git"), released: true });
	await d.command("#42");
	await until(() => f.sent.length === 2, "lo retoma");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), state.worktree);
});

test("flow_fase1: un .omi/flow.json inválido no arranca nada; sin archivo vale el default, que llega al merge, y lo que todavía no existe se saltea", async (t) => {
	const bad = await flowFixture(t, { flow: { version: 1, steps: [{ id: "disambiguation" }, { id: "implementation", settings: { auto_fix: true } }, { id: "pr" }] } });
	await drive(bad).command("#42");
	assert.ok(bad.notes.some((n) => n.type === "error" && /settings.auto_fix no va en este step/.test(n.message)));
	assert.equal(await readFlowState(join(bad.root, ".git"), 42), undefined);
	await assert.rejects(access(join(bad.home, "repo-worktrees")));

	const f = await flowFixture(t);
	const d = drive(f);
	// Todo pide confirmación. El triage se lleva el sí del arranque pero igual pregunta por su resultado, así que implementation también pregunta. Con los lentes de pr,
	// también antes de revisar (No la saltea).
	f.session.answers.push("Sí", "Sí", "Sí", "No", "Sí");
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.match(f.sent[0]!.content, /no declara gates/);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el flujo termina");
	const state = (await d.state())!;
	assert.deepEqual(state.skipped.map((s) => s.step), ["plan", "ship"], "triage ya existe: corre y dice sin plan, así que plan se saltea; ship llega después");
	assert.match(state.skipped[0]!.reason, /^el triage dijo sin plan: es un cambio chico y acotado$/); assert.match(state.skipped[1]!.reason, /Fase 6/);
	assert.deepEqual(state.triage, { plan: false, reason: "es un cambio chico y acotado", published: true });
	assert.deepEqual(state.rounds!.map((round) => [round.number, round.skipped]), [[1, true]], "No deja la revisión sin hacer, anotada en el estado");
	assert.ok(state.merge, "el default mergea");
	await until(() => f.notes.some((n) => n.message.includes("La sesión volvió al repo principal")), "el cierre del flujo");
	assert.deepEqual(await readdir(join(f.home, "repo-worktrees")), [], "y al terminar borra el worktree");
});

test("flow_fase1: /omi-flow stop con el Implementador en pleno turno mantiene sus tools restringidas hasta que el turno termina", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	const busy = f.ctx as unknown as { isIdle: () => boolean };
	busy.isIdle = () => false;
	await d.command("stop");
	assert.equal((await d.state())!.status, "paused");
	assert.equal((await d.call("bash", { command: "cat ~/.ssh/id_rsa" })).blocked, true, "el tool call que venía en camino no recupera bash");
	assert.notDeepEqual(f.active(), ["read", "bash", "edit", "write"]);
	busy.isIdle = () => true;
	await d.settle(true);
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"], "al terminar el turno vuelven las tools de la persona");
	assert.equal(await d.emit("tool_call", { toolName: "bash", input: { command: "true" }, toolCallId: "c" }), undefined, "bash ya no se bloquea");
});

test("flow_fase1: un stop durante el setup no es un setup en rojo ni le pasa el turno al Implementador", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [`node -e "setTimeout(() => {}, 1500)"`] }) });
	const d = drive(f);
	await d.command("#42");
	await until(async () => (await d.state())?.prepared === true, "el worktree");
	await d.command("stop");
	await new Promise((resolve) => setTimeout(resolve, 1800));
	const state = (await d.state())!;
	assert.equal(state.status, "paused"); assert.equal(state.reason, "Pausado con /omi-flow stop");
	assert.equal(f.sent.length, 0, "no arrancó el Implementador");
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"]);
});
