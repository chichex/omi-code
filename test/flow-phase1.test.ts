import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { IMPLEMENTER_TOOLS } from "../src/tui/flow/prompts.ts";
import { GATE, drive, flowFile, flowFixture, until } from "./helpers/flow.ts";

// #133 Fase 1: `/omi-flow #N` abre un PR draft con los gates en verde. Git real, `gh` y Pi falsos.
test("flow_fase1: /omi-flow #42 prepara el worktree, el Implementador cambia el código y OMI abre el PR draft", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ setup: [`node -e "require('fs').writeFileSync('setup.ok','')"`] }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque del Implementador");
	const state = (await d.state())!;
	assert.equal(state.branch, "omi/42-que-value-valga-2");
	assert.match(state.worktree, /repo-worktrees\/omi-42$/);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), state.worktree, "la sesión trabaja en el worktree");
	assert.equal(f.git(state.worktree, "rev-parse", "HEAD"), f.git(f.bare, "rev-parse", "main"), "sale de origin/main");
	assert.ok(await readFile(join(state.worktree, "setup.ok"), "utf8") === "", "el setup corrió en el worktree");
	const kickoff = f.sent[0]!.content;
	assert.match(kickoff, /El valor tiene que ser 2/); assert.match(kickoff, new RegExp(state.worktree));
	assert.match(kickoff, /falla \(exit 1\) · ya estaba en rojo antes de tocar código/, "los gates corrieron antes de tocar código");
	assert.deepEqual(f.active(), [...IMPLEMENTER_TOOLS].filter((name) => f.tools.has(name)), "el Implementador no tiene bash");
	assert.equal((await d.call("bash", { command: "ls" })).blocked, true);
	await d.call("write", { path: "value.txt", content: "2\n" });
	assert.equal(await readFile(join(f.root, "value.txt"), "utf8"), "1\n", "el repo principal no se toca");
	const bad = await d.call("omi_flow_done", { message: "cambio el valor", summary: "x" }).catch((error: unknown) => error);
	assert.match(String(bad), /commit convencional/);
	const done = await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Cambia `value.txt` a 2." });
	assert.equal(done.blocked, false); assert.match(done.text, /Gates en verde/);
	assert.equal(await d.settle(), "settled", "cerró el step: no se empuja al modelo");
	await until(async () => (await d.state())?.status === "done", "el flujo termina");
	const final = (await d.state())!;
	assert.equal(f.world.pulls.length, 1);
	const pr = f.world.pulls[0]!;
	assert.equal(pr.title, "fix: value vale 2"); assert.equal(pr.head, state.branch);
	assert.match(pr.body, /^<!-- omi-flow:pr -->\nCloses #42\n/); assert.match(pr.body, /✅ pasa · estaba en rojo en origin\/main/);
	assert.equal(f.git(f.bare, "rev-parse", `refs/heads/${state.branch}`), final.commit!.sha, "empujó el commit con los gates en verde");
	assert.equal(f.git(state.worktree, "log", "-1", "--format=%s"), "fix: value vale 2");
	assert.deepEqual(final.pr, { number: 100, url: `https://github.com/test/repo/pull/100` });
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined, "al terminar vuelve al repo principal");
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"], "devuelve las tools de la persona");
	assert.ok(f.notes.some((n) => /PR draft #100/.test(n.message)));
});

test("flow_fase1: lleva al worktree los cambios sin commitear del repo principal y avisa", async (t) => {
	const f = await flowFixture(t, { flow: flowFile(), dirty: { "value.txt": "2\n", "nuevo.txt": "N\n" } });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	const state = (await d.state())!;
	assert.equal(await readFile(join(state.worktree, "value.txt"), "utf8"), "2\n");
	assert.equal(await readFile(join(state.worktree, "nuevo.txt"), "utf8"), "N\n");
	assert.equal(f.git(f.root, "status", "--porcelain"), "", "el repo principal quedó limpio");
	assert.ok(f.notes.some((n) => n.type === "warning" && /Llevé 2 archivos sin commitear/.test(n.message)));
	assert.match(f.sent[0]!.content, /`.*`: pasa/, "con el cambio llevado, el gate ya pasa");
});

test("flow_fase1: cada cierre con gates en rojo gasta un intento; al agotarlos, pausa con el motivo", async (t) => {
	const f = await flowFixture(t, { flow: flowFile({ max_attempts: 2 }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	const first = await d.call("omi_flow_done", { message: "fix: intento", summary: "x" });
	assert.equal((first.result as { isError?: boolean }).isError, true); assert.match(first.text, /intento 1 de 2/); assert.match(first.text, /Te quedan 1 intento/);
	const second = await d.call("omi_flow_done", { message: "fix: intento", summary: "x" });
	assert.match(second.text, /Se agotaron los intentos/);
	assert.equal(await d.settle(), "settled");
	const state = (await d.state())!;
	assert.equal(state.status, "paused"); assert.match(state.reason!, /siguen en rojo después de 2 intentos/);
	assert.equal(f.world.pulls.length, 0);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), state.worktree, "pausado, el chat sigue en el worktree");
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"], "pausado, el chat tiene sus tools");
});

test("flow_fase1: el Implementador que corta sin cerrar recibe un empujón; la segunda vez el flujo se pausa", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.equal(await d.settle(), "continued");
	assert.equal(await d.settle(), "settled");
	const state = (await d.state())!;
	assert.equal(state.status, "paused"); assert.match(state.reason!, /sin cerrar el step/);
});

test("flow_fase1: lo que dejan el setup y los gates no entra en el commit; el Implementador sabe qué quedó afuera", async (t) => {
	const leaves = (file: string) => `node -e "require('fs').writeFileSync('${file}','x')"`;
	// late.out aparece recién cuando el cambio está: lo deja la corrida de omi_flow_done, no la de antes de tocar código.
	const late = `node -e "if (require('fs').readFileSync('value.txt','utf8').trim()==='2') require('fs').writeFileSync('late.out','x')"`;
	const f = await flowFixture(t, { flow: flowFile({ setup: [leaves("setup.out")], gates: [`${leaves("cov.out")} && ${GATE}`, late] }) });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	assert.deepEqual((await d.state())!.artifacts!.sort(), ["cov.out", "setup.out"]);
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("write", { path: "nuevo.txt", content: "N\n" });
	const done = await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	const state = (await d.state())!;
	assert.deepEqual(f.git(state.worktree, "show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["nuevo.txt", "value.txt"]);
	assert.match(done.text, /No entraron en el commit un archivo que dejaron los gates: late\.out\./);
	assert.doesNotMatch(done.text, /cov\.out|setup\.out/, "lo que ya estaba antes de tocar código no se vuelve a avisar");
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el PR draft");
	assert.equal(f.world.pulls.length, 1, "los archivos sueltos no frenan el PR: se publica el commit con los gates en verde");
});

test("flow_fase1: /omi-flow #42 con el flujo terminado muestra su estado aunque el issue ya esté cerrado", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await until(async () => (await d.state())?.status === "done", "el flujo termina");
	f.world.issues.delete(42);
	await d.command("#42");
	assert.ok(!f.notes.some((n) => n.type === "error"), f.notes.map((n) => n.message).join("\n"));
	assert.match(f.notes.at(-1)!.message, /Flujo #42 · terminado/);
});

test("flow_fase1: un pedido en texto con un .omi/flow.json inválido no crea el issue", async (t) => {
	const f = await flowFixture(t, { flow: { version: 1, steps: [{ id: "disambiguation" }, { id: "pr" }] } });
	await drive(f).command("Que value valga 2");
	assert.ok(f.notes.some((n) => n.type === "error" && /falta el step implementation/.test(n.message)));
	assert.deepEqual([...f.world.issues.keys()], [42], "no quedó un issue huérfano");
});
