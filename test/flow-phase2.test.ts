import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GATE, check, drive, flowFile, flowFixture, load, until, type Fixture } from "./helpers/flow.ts";

// #137, Fase 2 de #133: el step merge, del PR draft al merge. Git real con un origin bare, `gh` y Pi falsos.
const withMerge = (settings: Record<string, unknown>, implementation: Record<string, unknown> = {}) => flowFile(implementation, { auto: true }, [{ id: "merge", settings }]);
type Driver = ReturnType<typeof drive>;

/** Del arranque al step merge: el Implementador deja value en 2 y cierra; OMI abre el PR draft. */
async function toMerge(f: Fixture, d: Driver): Promise<void> {
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque del Implementador");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Cambia value.txt a 2." });
	await d.settle();
}
/** Hasta que el flujo está en `want` (pausado, con la sesión enterada) o, si no llega, un error con el estado, el pie y los últimos avisos. */
const status = (d: Driver, want: string) => d.reached(want);
/** done se guarda antes de soltar la sesión y borrar el worktree: esto espera el aviso del final. */
const finished = (f: Fixture) => until(() => f.notes.some((n) => n.message.includes("La sesión volvió al repo principal")), "el cierre del flujo");
const puts = (f: Fixture) => f.world.calls.filter((args) => args[0] === "api" && args.includes("PUT"));
const reruns = (f: Fixture) => f.world.calls.filter(([area, verb]) => area === "run" && verb === "rerun");
const ready = (f: Fixture) => f.world.calls.some(([area, verb]) => area === "pr" && verb === "ready");
const JOB = "https://github.com/test/repo/actions/runs/101/job/";
const exists = (path: string) => access(path).then(() => true, () => false);
const noAdmin = (f: Fixture) => assert.ok(!f.world.calls.flat().some((arg) => /admin/i.test(arg)), "nunca un flag ni un parámetro de admin");

test("flow_fase2: con merge en auto, pasa el PR a listo, espera el CI, mergea el SHA revisado con su method y borra el worktree", async (t) => {
	const leaves = (file: string) => `node -e "require('fs').writeFileSync('${file}','x')"`;
	// late.out lo deja la corrida de gates del cierre: tampoco es de la persona.
	const late = `node -e "if (require('fs').readFileSync('value.txt','utf8').trim()==='2') require('fs').writeFileSync('late.out','x')"`;
	const f = await flowFixture(t, { flow: withMerge({ auto: true, method: "rebase" }, { setup: [leaves("setup.out")], gates: [GATE, late] }) });
	let reads = 0;
	f.world.checks = () => [check("tests", ++reads > 3 ? "SUCCESS" : undefined)];
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "done"); await finished(f);
	const state = (await d.state())!;
	assert.ok(f.world.calls.some((args) => args[0] === "pr" && args[1] === "ready" && args[2] === "100"), "el PR pasó a listo");
	assert.deepEqual(puts(f), [["api", "repos/test/repo/pulls/100/merge", "--method", "PUT", "--hostname", "github.com", "-f", `sha=${state.commit!.sha}`, "-f", "merge_method=rebase"]]);
	noAdmin(f);
	assert.ok(f.flows.some((flow) => flow?.work === "CI del PR #100: `CI / tests` en curso (0 min de 30)"), "el pie dice qué espera");
	assert.equal(state.merge!.commit, f.git(f.bare, "rev-parse", "main"), "anota el commit del merge");
	assert.equal(state.merge!.at, "2026-12-09T13:00:00Z");
	assert.match(state.reason!, /^PR #100 mergeado: https:\/\/github\.com\/test\/repo\/pull\/100$/);
	assert.equal(await exists(state.worktree), false, "borró el worktree");
	assert.equal(f.git(f.root, "rev-parse", `refs/heads/${state.branch}`), state.commit!.sha, "la rama queda con su commit");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined, "la sesión volvió al repo principal");
	assert.deepEqual(f.active(), ["read", "bash", "edit", "write"]);
	assert.ok(f.notes.some((n) => n.message.includes(`borré el worktree ${state.worktree}`)));
	assert.ok(!f.notes.some((n) => n.type === "warning" || n.type === "error"), f.notes.map((n) => n.message).join("\n"));
});

for (const [failures, code, want, delays] of [
	[1, 503, "done", [5000]], [4, 503, "paused", [5000, 15_000, 45_000]], [1, 422, "paused", []],
] as const) {
	test(`flow_fase2: ${failures} fallo(s) HTTP ${code} durante el CI: termina ${want}`, async (t) => {
		const waits: number[] = [];
		const f = await flowFixture(t, { flow: withMerge({ auto: true }), ci: { sleep: async (ms) => { waits.push(ms); } } });
		let reads = 0;
		f.world.failCall = ([area, verb]) => area === "pr" && verb === "view" && ++reads > 2 && reads <= failures + 2 ? `HTTP ${code}: lectura ${reads}` : undefined;
		const d = drive(f);
		await toMerge(f, d);
		await status(d, want);
		assert.deepEqual(waits, delays);
		if (want === "done") {
			await finished(f);
			assert.equal(puts(f).length, 1);
			assert.equal(reads, 5, "dos lecturas antes de listo, fallo, verde y confirmación");
			const retry = f.flows.findIndex((flow) => flow?.work === "GitHub respondió 503, reintento en 5 s");
			assert.ok(retry >= 0);
			assert.equal(f.flows[retry + 1]?.work, "esperando el CI del PR #100");
		} else {
			assert.equal(puts(f).length, 0);
			assert.equal(reads, failures + 2, "el sondeo no agrega otro intento");
			assert.equal((await d.state())!.reason, `GitHub no pudo completar gh pr view: HTTP ${code}: lectura ${reads}`);
		}
	});
}

test("flow_fase2: avisa si el rojo incluye checks sin run, y pausa sin reintentar ni mergear", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	f.session.answers.push("Sí");
	f.world.checks = () => [check("tests", "FAILURE"), check("cierre", "FAILURE", undefined, JOB + "201"), check("packaging", "SUCCESS")];
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	const state = (await d.state())!;
	assert.equal(state.step, "merge");
	assert.match(f.selects.at(-1)!.title, /CI en rojo: fallaron `CI \/ tests` y `CI \/ cierre`\.\nSí: .*Si queda algún fallo sin run de GitHub Actions, pauso sin reintentar ningún job\./);
	assert.match(state.reason!, /^El CI del PR #100 está en rojo: fallaron `CI \/ tests` y `CI \/ cierre`\./);
	assert.equal(state.ciRerunSha, undefined);
	assert.equal(reruns(f).length, 0);
	assert.equal(puts(f).length, 0);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), state.worktree, "pausado, el chat sigue en el worktree");
});

test("flow_fase2: si el CI no termina en el plazo, pausa con lo pendiente; /omi-flow vuelve a esperarlo y mergea", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }), ci: { limitMs: 60_000 } });
	f.world.checks = () => [check("tests"), check("packaging", "SUCCESS")];
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	assert.match((await d.state())!.reason!, /^El CI del PR #100 no terminó en 1 min: sigue pendiente `CI \/ tests`\./);
	assert.equal(puts(f).length, 0);
	f.world.checks = () => [check("tests", "SUCCESS"), check("packaging", "SUCCESS")];
	await d.command("");
	await status(d, "done");
	assert.equal(puts(f).length, 1);
});

test("flow_fase2: si GitHub rechaza el merge (rama protegida), pausa con su motivo y nunca pide bypass de admin", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
	f.world.refuse = 'gh: Required status check "cierre" is expected. (HTTP 405)';
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	const state = (await d.state())!;
	assert.match(state.reason!, /^GitHub no mergeó el PR #100: .*Required status check "cierre" is expected/);
	assert.equal(state.merge, undefined);
	assert.equal(puts(f).length, 1, "un solo PUT, sin reintentos");
	noAdmin(f);
	assert.equal(await exists(state.worktree), true);
});

test("flow_fase2: si el PR avanzó a otro HEAD, no mergea y pausa con el motivo", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	f.session.answers.push("No");
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	const state = (await d.state())!;
	await writeFile(join(state.worktree, "otro.txt"), "x\n");
	f.git(state.worktree, "add", "otro.txt"); f.git(state.worktree, "commit", "-q", "-m", "chore: otro");
	f.git(state.worktree, "push", "-q", "origin", `HEAD:refs/heads/${state.branch}`);
	await d.command("");
	await until(async () => /avanzó/.test((await d.state())?.reason ?? ""), "la pausa por el HEAD nuevo");
	assert.match((await d.state())!.reason!, new RegExp(`^El PR #100 avanzó a ${f.git(state.worktree, "rev-parse", "HEAD").slice(0, 12)}: OMI mergea sólo el commit que pasó los gates \\(${state.commit!.sha.slice(0, 12)}\\)`));
	assert.equal(puts(f).length, 0);
	assert.equal(f.selects.length, 1, "no vuelve a preguntar: el PR ya no es el revisado");
});

test("flow_fase2: con auto en false pregunta Sí o No; No deja el flujo quieto y /omi-flow mergea sin volver a preguntar", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	f.session.answers.push("No");
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	assert.deepEqual(f.selects.at(-1)!.options, ["Sí", "No"]);
	assert.match(f.selects.at(-1)!.title, /^Merge · issue #42\nPR #100 · [0-9a-f]{7} fix: value vale 2\nCI en verde \(1 check\)\.\nSí: .*con squash si el CI lo permite\.\n¿Mergeo el PR\?\nEsc pausa$/);
	const paused = (await d.state())!;
	assert.equal(paused.step, "merge"); assert.equal(paused.reason, "Pausado por la persona");
	assert.ok(!f.world.calls.some((args) => args[1] === "ready"), "pausado, no toca el PR");
	assert.equal(puts(f).length, 0);
	// Decir que no, revisar el PR y retomar es decir «ya lo revisé» (#145), incluido el reintento.
	let sent = false;
	f.world.onRerun = () => { sent = true; };
	f.world.checks = () => [sent ? check("tests", "SUCCESS", undefined, JOB + "301") : check("tests", "FAILURE", undefined, JOB + "201")];
	await d.command("");
	await status(d, "done"); await finished(f);
	assert.equal(f.selects.length, 1);
	assert.equal(reruns(f).length, 1);
	assert.match(puts(f)[0]!.join(" "), /merge_method=squash/);
});

test("flow_fase2: muestra el rojo antes del Sí, reintenta una vez y sólo mergea cuando ve el verde nuevo", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	const select = f.ctx.ui.select;
	f.ctx.ui.select = async (title, options, opts) => {
		assert.match(title, /CI en rojo: fallaron `CI \/ tests \(2\)` y `CI \/ cierre`\.\nSí: .*vuelvo a correr una vez los jobs que fallaron\. Sólo lo mergeo .* si el CI lo permite\./);
		assert.equal(reruns(f).length, 0);
		assert.equal(ready(f), false);
		return select(title, options, opts);
	};
	f.session.answers.push("Sí");
	const d = drive(f);
	const old = [check("tests (2)", "FAILURE", undefined, JOB + "201"), check("cierre", "FAILURE", undefined, JOB + "202")];
	let reads = 0, sent = false;
	f.world.onRerun = async () => {
		const saved = (await d.state())!;
		assert.equal(saved.ciRerunSha, saved.commit!.sha, "reserva en disco antes del comando");
		assert.equal(puts(f).length, 0);
		sent = true;
	};
	f.world.checks = (p) => {
		if (p.state === "MERGED") return [];
		assert.equal(puts(f).length, 0);
		if (!sent || ++reads === 1) return old;
		const at = "2026-12-09T12:01:00Z", conclusion = reads === 2 ? undefined : "SUCCESS";
		return [...old, check("tests (2)", conclusion, at, JOB + "301"), check("cierre", conclusion, at, JOB + "302")];
	};
	await toMerge(f, d);
	await status(d, "done"); await finished(f);
	assert.equal(reads, 3, "vio el rojo viejo, los jobs en curso y recién después el verde");
	assert.deepEqual(reruns(f), [["run", "rerun", "101", "--failed", "--repo", "test/repo"]]);
	const sha = (await d.state())!.commit!.sha;
	assert.equal(puts(f).length, 1);
	assert.ok(puts(f)[0]!.includes(`sha=${sha}`));
});

test("flow_fase2: auto avisa; si falla el reintento, pausa y no lo repite al retomar", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
	const d = drive(f);
	let sent = false;
	f.world.checks = () => [check("tests", "FAILURE", sent ? "2026-12-09T12:01:00Z" : undefined, JOB + (sent ? "301" : "201"))];
	f.world.onRerun = () => { sent = true; };
	await toMerge(f, d);
	await status(d, "paused");
	const before = (await d.state())!;
	assert.match(before.reason!, /falló `CI \/ tests`\. El reintento para este commit ya se usó\./);
	assert.equal(f.selects.length, 0);
	assert.ok(f.notes.some((n) => n.message.includes("vuelvo a correr los jobs que fallaron")));
	await d.command("");
	await until(async () => {
		const saved = await d.state();
		return saved?.status === "paused" && saved.revision > before.revision;
	}, "la pausa al volver a ver rojo");
	assert.equal(reruns(f).length, 1);
	assert.equal(puts(f).length, 0);
	assert.equal((await d.state())!.reason, before.reason);
});

test("flow_fase2: el conflicto pausa antes de pasar a listo y conserva el Sí para el reintento", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	let sent = false;
	f.world.onRerun = () => { sent = true; };
	f.world.checks = () => [sent ? check("tests", "SUCCESS", undefined, JOB + "301") : check("tests", "FAILURE", undefined, JOB + "201")];
	f.world.onCall = ([area, verb]) => { if (area === "pr" && verb === "view") f.world.pulls[0]!.mergeable = "CONFLICTING"; };
	f.session.answers.push("Sí");
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	assert.match(f.selects.at(-1)!.title, /CI en rojo: falló `CI \/ tests`\.\nEl PR #100 choca con main: .*\nSí: pauso si sigue el conflicto\./);
	const state = (await d.state())!;
	assert.match(state.reason!, /choca con main.*\/omi-flow/);
	assert.equal(state.ciRerunSha, undefined);
	assert.equal(ready(f), false);
	assert.equal(reruns(f).length, 0);
	assert.equal(puts(f).length, 0);

	// Al retomar con el Sí guardado, el conflicto vuelve entre la primera lectura y el paso a listo.
	let reads = 0;
	f.world.onCall = ([area, verb]) => {
		if (area === "pr" && verb === "view") f.world.pulls[0]!.mergeable = ++reads === 1 ? "UNKNOWN" : "CONFLICTING";
	};
	await d.command("");
	await until(async () => {
		const saved = await d.state();
		return saved?.status === "paused" && saved.revision > state.revision;
	}, "una nueva pausa por conflicto");
	await status(d, "paused");
	assert.match((await d.state())!.reason!, /choca con main/);
	assert.equal(ready(f), false);
	assert.equal(reruns(f).length, 0);

	delete f.world.onCall;
	f.world.pulls[0]!.mergeable = "UNKNOWN";
	await d.command("");
	await status(d, "done"); await finished(f);
	assert.equal(f.selects.length, 1);
	assert.equal(reruns(f).length, 1);
	assert.equal(puts(f).length, 1);
});

test("flow_fase2: en auto pausa si detecta un conflicto durante la espera, antes de reintentar", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
	f.world.checks = (p) => {
		if (p.mergeable === "CONFLICTING") return [check("tests", "FAILURE", undefined, JOB + "201")];
		if (p.isDraft === false) p.mergeable = "CONFLICTING"; // se informa a partir de la próxima lectura
		return [check("tests")];
	};
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	assert.match((await d.state())!.reason!, /choca con main/);
	assert.equal(f.selects.length, 0);
	assert.equal(ready(f), true);
	assert.equal(reruns(f).length, 0);
	assert.equal(puts(f).length, 0);
});

test("flow_fase2: un HTTP 503 al pedir el rerun conserva la reserva y al retomar un rollup vacío no habilita merge", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }), ci: { limitMs: 80_000 } });
	f.world.checks = () => [check("tests", "FAILURE", undefined, JOB + "201")];
	f.world.failCall = ([area, verb]) => area === "run" && verb === "rerun" ? "HTTP 503: se perdió la respuesta" : undefined;
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	const before = (await d.state())!;
	assert.match(before.reason!, /No pude confirmar el reintento del run 101 .*HTTP 503: se perdió la respuesta.*OMI no lo repite solo/);
	assert.equal(before.ciRerunSha, before.commit!.sha);
	assert.equal(reruns(f).length, 1);
	assert.equal(puts(f).length, 0);

	f.world.checks = () => [];
	await d.command("");
	await until(async () => {
		const saved = await d.state();
		return saved?.status === "paused" && saved.revision > before.revision;
	}, "la pausa con el rollup vacío", 30000, d.diagnose);
	assert.match((await d.state())!.reason!, /GitHub no informó ningún check.*no repite el pedido/);
	assert.equal(reruns(f).length, 1);
	assert.equal(puts(f).length, 0);
});

test("flow_fase2: si vence el plazo con un rerun en vuelo, pausa e ignora la respuesta tardía", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }), ci: { limitMs: 40, now: () => 0 } });
	const d = drive(f);
	let release = () => {};
	t.after(() => release());
	f.world.onRerun = () => new Promise<void>((resolve) => { release = resolve; });
	f.world.checks = () => [check("tests", "FAILURE", undefined, JOB + "201")];
	await toMerge(f, d);
	await status(d, "paused");
	const state = (await d.state())!;
	assert.match(state.reason!, /No pude confirmar el reintento del run 101 .*se venció el plazo del CI/);
	assert.equal(state.ciRerunSha, state.commit!.sha);
	f.world.checks = () => [check("tests", "SUCCESS", undefined, JOB + "301")];
	release();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reruns(f).length, 1);
	assert.equal(puts(f).length, 0);
});

test("flow_fase2: un merge hecho afuera cuenta: termina bien, anota su commit y no vuelve a mergear", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	f.session.answers.push("No");
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	Object.assign(f.world.pulls[0]!, { state: "MERGED", merge: "e".repeat(40) });
	await d.command("");
	await status(d, "done"); await finished(f);
	const state = (await d.state())!;
	assert.equal(state.merge!.commit, "e".repeat(40));
	assert.equal(puts(f).length, 0);
	assert.equal(f.selects.length, 1, "no pregunta por un merge que ya pasó");
	assert.equal(await exists(state.worktree), false);
});

test("flow_fase2: un PR cerrado sin merge termina el flujo en done, con su motivo y sin error", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: false }) });
	f.session.answers.push("No");
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "paused");
	f.world.pulls[0]!.state = "CLOSED";
	await d.command("");
	await status(d, "done"); await finished(f);
	const state = (await d.state())!;
	assert.equal(state.reason, "El PR #100 se cerró sin merge: https://github.com/test/repo/pull/100");
	assert.equal(state.pr!.closed, true); assert.equal(state.merge, undefined);
	assert.equal(puts(f).length, 0);
	assert.ok(!f.notes.some((n) => n.type === "error"), f.notes.map((n) => n.message).join("\n"));
	assert.equal(await exists(state.worktree), false);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined);
});

test("flow_fase2: un corte después del PUT y antes de guardar no mergea dos veces: al retomar lee el PR mergeado", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
	const first = drive(f);
	f.world.onMerge = async () => { await first.emit("session_shutdown", {}); };
	await toMerge(f, first);
	await until(() => puts(f).length === 1, "el PUT");
	// La sesión ya se cerró (no muestra más nada): alcanza con el disco, y `status` esperaría 2 s por una sesión que no va a hablar.
	await until(async () => (await first.state())?.status === "paused", "el flujo paused", 30000, first.diagnose);
	const cut = (await first.state())!;
	assert.equal(cut.step, "merge"); assert.equal(cut.merge, undefined, "el corte llegó antes de guardar el merge");
	const reopened = await load(f), second = drive(f, reopened);
	await second.emit("session_start", { reason: "resume" });
	await second.command("");
	await status(second, "done"); await finished(f);
	const state = (await second.state())!;
	assert.equal(puts(f).length, 1, "no repitió el PUT");
	assert.equal(state.merge!.commit, f.git(f.bare, "rev-parse", "main"));
	assert.equal(await exists(state.worktree), false);
});

for (const [code, attempts] of [[503, 4], [422, 1]] as const) {
	test(`flow_fase2: HTTP ${code} al confirmar el merge no abre otro presupuesto de lecturas`, async (t) => {
		const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
		let reads = 0;
		f.world.onMerge = () => {
			f.world.failCall = ([area, verb]) => area === "pr" && verb === "view" ? `HTTP ${code}: confirmación ${++reads}` : undefined;
		};
		const d = drive(f);
		await toMerge(f, d);
		await status(d, "paused");
		assert.equal(puts(f).length, 1);
		assert.equal(reads, attempts);
		assert.equal((await d.state())!.reason, `GitHub no pudo completar gh pr view: HTTP ${code}: confirmación ${attempts}`);
	});
}

test("flow_fase2: un worktree con cambios que no son del flujo no se borra al terminar; avisa con la ruta", async (t) => {
	const f = await flowFixture(t, { flow: withMerge({ auto: true }) });
	const d = drive(f);
	f.world.onMerge = async () => { await writeFile(join((await d.state())!.worktree, "mio.txt"), "mío\n"); };
	await toMerge(f, d);
	await status(d, "done"); await finished(f);
	const state = (await d.state())!;
	assert.ok(state.merge, "el merge se hizo igual");
	assert.equal(await exists(join(state.worktree, "mio.txt")), true, "el worktree sigue");
	const warning = f.notes.find((n) => n.type === "warning")!;
	assert.equal(warning.message, `No borré el worktree ${state.worktree}: tiene cambios que no son del flujo (mio.txt). Revisalos; para borrarlo, git worktree remove --force ${state.worktree}`);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined, "la sesión vuelve igual al repo principal");
});

test("flow_fase2: sin merge en el flow.json, el flujo termina en el PR draft y el worktree queda", async (t) => {
	const f = await flowFixture(t, { flow: flowFile() });
	const d = drive(f);
	await toMerge(f, d);
	await status(d, "done"); await finished(f);
	const state = (await d.state())!;
	assert.equal(state.reason, "PR draft listo: https://github.com/test/repo/pull/100");
	assert.equal(await exists(state.worktree), true);
	assert.ok(!f.world.calls.some((args) => args[1] === "ready" || (args[0] === "api" && args.includes("PUT"))));
});
