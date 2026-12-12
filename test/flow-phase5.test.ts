// #177, Fase 5 de #133: con el triage en «con plan», `plan` escribe un plan antes de implementar, lo publica en el issue (la sección de OMI y el comentario «Plan vN»), los lentes de
// `plan` lo revisan en rondas como los de `pr`, el Planificador lo corrige y `implementation` trabaja con el plan vigente. Git real con un origin bare, `gh` y el modelo falsos: lo
// que contestan el Planificador, los lentes y el verificador sale de cada test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { OMI_LENSES, type FlowStep } from "../src/flow/config.ts";
import { PLAN_INSTRUCTIONS, planContext, planLensSystem, planVerifierSystem } from "../src/flow/lenses.ts";
import { parsePlanReply, planMarkdown, PLAN_MAX } from "../src/flow/plan.ts";
import { PLAN_MARKER, PLAN_ROUND_MARKER } from "../src/flow/review-comment.ts";
import { stepRun } from "../src/flow/steps.ts";
import { PLAN_VERIFIER_REPLY_FORMAT } from "../src/flow/verifier.ts";
import { GATE, MODEL, drive, flowFixture, toolTexts, until, useTools, type Fixture, type LensCall } from "./helpers/flow.ts";

/** La respuesta de `disambiguation` y de `triage` a un pedido claro, con el triage que se pida. */
const intake = (plan: boolean) => ({ lens }: LensCall) => lens === "exploración" ? "No hay nada que explorar: el pedido toca value.txt." : lens === "inferencias" ? JSON.stringify({ inferences: [] }) : JSON.stringify({ plan, reason: plan ? "toca varias capas" : "es un cambio chico" });
/** El flow.json: `disambiguation`, `triage`, `plan` (con sus lentes; `false`: no está), `implementation` y `pr` (con sus lentes, sin merge). */
function flow(options: { plan?: Record<string, unknown> | false; lenses?: string[]; prLenses?: string[]; triage?: boolean; implementation?: Record<string, unknown> } = {}) {
	// Las perillas de revisión (auto_review, auto_fix, max_rounds) sólo valen en un step con lentes.
	const reviewed = (ids: string[], settings: Record<string, unknown>) => ids.length ? { settings: { auto: true, auto_review: true, auto_fix: true, max_rounds: 2, ...settings }, lenses: ids.map((id) => ({ id })) } : { settings: { auto: true, ...settings } };
	return { version: 1, steps: [
		{ id: "disambiguation" }, { id: "triage", settings: { auto: options.triage ?? true } },
		...(options.plan === false ? [] : [{ id: "plan", ...reviewed(options.lenses ?? ["completeness"], options.plan ?? {}) }]),
		{ id: "implementation", settings: { auto: true, gates: [GATE], ...options.implementation } }, { id: "pr", ...reviewed(options.prLenses ?? [], {}) },
	] };
}
/** Un plan como lo devuelve el Planificador. `extra` pisa o suma campos (en una corrección: `summary` y `handled`). */
const plan = (extra: Record<string, unknown> = {}) => JSON.stringify({
	steps: [{ files: ["value.txt"], text: "Dejar el valor en 2." }], tests: [{ files: ["test/value.test.ts"], text: "value.txt vale 2." }], decisions: ["Sin dependencias nuevas: no hacen falta."], ...extra,
});
/** El plan v2 de los tests de corrección: suma un paso para la lista vacía. */
const second = (handled: unknown[], summary = "sumé el caso de lista vacía (hallazgo de `completeness`)") => plan({
	steps: [{ files: ["value.txt"], text: "Dejar el valor en 2." }, { files: ["test/value.test.ts"], text: "Cubrir la lista vacía." }], summary, handled,
});
const finding = (severity: string, text: string, at: string | null = "Paso 1") => JSON.stringify({ findings: [{ severity, text, at }] });
const NONE = JSON.stringify({ findings: [] }), VERIFIED = JSON.stringify({ findings: [], discarded: [] });

interface Script {
	/** Lo que contesta el Planificador a su llamada número `n` (desde 1). */
	planner: (call: LensCall, n: number) => string | Error;
	/** Lo que contesta cada lente de `plan` a su llamada número `n`; sin esto, ningún hallazgo. */
	lens?: (call: LensCall, n: number) => string | Error;
	/** El verificador de `plan`; sin esto, no cambia nada. */
	verifier?: (call: LensCall) => string;
	/** Un lente de `pr`, si el test llega ahí. */
	pr?: (call: LensCall) => string;
}
/** Qué contesta cada modelo falso, y cuántas veces lo llamaron. */
function script(f: Fixture, handlers: Script) {
	const count = { planner: 0, lens: 0 };
	f.world.lens = (call) => {
		if (call.lens === "planificador") return handlers.planner(call, ++count.planner);
		if (!call.system.includes("revisión de un plan")) return handlers.pr?.(call) ?? NONE;
		if (call.lens === "verificador") return handlers.verifier?.(call) ?? VERIFIED;
		return handlers.lens?.(call, ++count.lens) ?? NONE;
	};
	return count;
}
const errors = (f: Fixture) => f.notes.filter((n) => n.type === "error").map((n) => n.message);
const planner = (f: Fixture) => f.world.lensCalls.filter((call) => call.lens === "planificador");
/** Los comentarios de OMI y de personas del issue 42, en orden, y sus marcadores. */
const comments = (f: Fixture) => f.world.comments.filter((c) => c.kind === "issue" && c.number === 42);
const markers = (f: Fixture) => comments(f).map((c) => c.body.split("\n", 1)[0]);
const started = (f: Fixture, count = 1) => until(() => f.sent.length === count, "el arranque del Implementador", 30000, async () => `${JSON.stringify({ avisos: f.notes.slice(-6).map((n) => n.message.slice(0, 300)) })}\n${await drive(f).diagnose()}`);
const body = (f: Fixture) => f.world.issues.get(42)!.body;

test("flow_fase5: con «con plan», plan corre: el Planificador lee el repo en la base, la sección queda con «Plan v1» y el issue tiene su comentario; el Implementador recibe el plan", async (t) => {
	const f = await flowFixture(t, { flow: flow(), dirty: { "value.txt": "99\n" } });
	f.world.intake = intake(true);
	script(f, { planner: () => plan() });
	// El Planificador pide leer un archivo y después contesta: la primera vuelta es de tools.
	const answer = f.world.lens!;
	f.world.lens = (call) => call.lens === "planificador" && call.messages.length === 1 ? useTools({ name: "read", arguments: { path: "value.txt" } }) : answer(call);
	const d = drive(f);
	await d.command("#42");
	await started(f);
	assert.deepEqual(errors(f), []);
	const state = (await d.state())!, calls = planner(f);
	assert.deepEqual(state.skipped, [], "con «con plan» nada se saltea");
	assert.deepEqual(state.plan!.versions.map((v) => [v.number, v.steps.length, v.published, v.link, v.comment !== undefined]), [[1, 1, true, undefined, true]]);
	assert.equal(calls.length, 2, "una vuelta con tools y la respuesta");
	assert.deepEqual((calls[0]!.tools as { name: string }[]).map((tool) => tool.name), ["read", "grep", "ls"], "lee el repo con las tools de los lentes: nada que edite ni corra comandos");
	assert.match(toolTexts(calls[1]!)[0]!, /^value\.txt \(líneas 1 a 1 de 1\)\n1: 1$/, "lee origin/main, no lo que el repo principal tiene sin commitear");
	assert.match(calls[0]!.system, /no le preguntás nada a nadie/); assert.match(calls[0]!.system, /`steps` \(obligatorio\)/);
	assert.match(calls[0]!.user, /Que value valga 2/); assert.match(calls[0]!.user, /Con plan · toca varias capas/, "recibe el triage");
	// La sección de OMI lleva el plan, después del triage; el pedido queda arriba, tal cual.
	assert.ok(body(f).startsWith("El valor tiene que ser 2.\n\n<!-- omi-flow:section -->"));
	assert.match(body(f), /### Triage\n\*\*Con plan\*\* · toca varias capas\n\n### Plan v1 · 1 paso\n\n\*\*Pasos\*\*\n1\. `value\.txt`: Dejar el valor en 2\.\n\n\*\*Tests\*\*\n- `test\/value\.test\.ts`: value\.txt vale 2\.\n\n\*\*Decisiones\*\*\n- Sin dependencias nuevas: no hacen falta\.\n<!-- \/omi-flow:section -->/);
	// El issue recibe «Plan v1 · 1 paso» y el comentario de la ronda de los lentes.
	assert.deepEqual(markers(f), [PLAN_MARKER(1), PLAN_ROUND_MARKER(1)]);
	assert.match(comments(f)[0]!.body, /^<!-- omi-flow:plan:1 -->\n### Plan v1 · 1 paso\n\n\*\*Pasos\*\*\n1\. `value\.txt`: Dejar el valor en 2\./);
	assert.match(comments(f)[1]!.body, /### Revisión del plan de OMI Flow · ronda 1 de 2\nPlan revisado: `Plan v1`\.\n\nNo hay hallazgos que abran ronda\./);
	assert.match(comments(f)[1]!.body, /`completeness`: 0 hallazgos/);
	assert.equal(state.plan!.versions[0]!.comment!.url, `https://github.com/test/repo/issues/42#issuecomment-${comments(f)[0]!.id}`);
	// El Implementador recibe el plan vigente.
	assert.match(f.sent[0]!.content, /## Plan vigente \(Plan v1\)\nEl plan que escribió el Planificador y revisaron los lentes de `plan`/);
	assert.match(f.sent[0]!.content, /Paso 1\. \[value\.txt\] Dejar el valor en 2\./); assert.doesNotMatch(f.sent[0]!.content, /Notas de la última revisión del plan/);
	assert.deepEqual(state.plan!.rounds.map((round) => [round.number, round.version, round.stage]), [[1, 1, "done"]]);
});

test("flow_fase5: con «sin plan», plan se saltea y lo dice; implementation usa el sí del arranque y pregunta por el pedido", async (t) => {
	const f = await flowFixture(t, { flow: flow({ implementation: { auto: false } }) });
	f.world.intake = intake(false);
	const calls = script(f, { planner: () => new Error("no tendría que llamarse") });
	await drive(f).command("#42");
	await started(f);
	const state = (await drive(f).state())!;
	assert.deepEqual(state.skipped.map((s) => [s.step, s.reason]), [["plan", "el triage dijo sin plan: es un cambio chico"]]);
	assert.ok(f.notes.some((n) => /plan salteado: el triage dijo sin plan: es un cambio chico/.test(n.message)));
	assert.equal(f.selects.length, 0, "arrancar es el sí a implementation");
	assert.deepEqual([calls.planner, state.plan, comments(f).length], [0, undefined, 0]); assert.doesNotMatch(body(f), /### Plan v/);
	assert.doesNotMatch(f.sent[0]!.content, /Plan vigente/);
});

test("flow_fase5: con max_rounds: 2, un hallazgo medium lleva el plan a v2 con su comentario «Plan v2 · …», la sección queda en v2 y la ronda 2 sólo anota; el Implementador recibe el plan y las notas", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	const calls = script(f, {
		planner: (_call, n) => n === 1 ? plan() : second([{ id: "h1", fixed: true, note: "agregué el paso 2 con la lista vacía" }]),
		lens: (_call, n) => n === 1 ? finding("medium", "No cubre la lista vacía.", "Paso 1") : finding("medium", "El paso 2 no nombra el archivo del test.", "Paso 2"),
	});
	const d = drive(f);
	await d.command("#42");
	await started(f);
	assert.deepEqual(errors(f), []);
	const state = (await d.state())!;
	assert.deepEqual([calls.planner, calls.lens], [2, 2]);
	assert.deepEqual(state.plan!.versions.map((v) => [v.number, v.steps.length, v.published]), [[1, 1, true], [2, 2, true]]);
	assert.deepEqual(state.plan!.rounds.map((round) => [round.number, round.version, round.stage, round.fixed, round.findings.map((one) => [one.severity, one.at])]), [[1, 1, "done", 2, [["medium", "Paso 1"]]], [2, 2, "done", undefined, [["medium", "Paso 2"]]]]);
	assert.deepEqual(state.plan!.rounds[0]!.findings[0]!.outcome, { fixed: true, note: "agregué el paso 2 con la lista vacía" });
	assert.deepEqual(state.plan!.rounds[1]!.findings[0]!.outcome, undefined, "la última revisión sólo anota");
	assert.deepEqual(markers(f), [PLAN_MARKER(1), PLAN_ROUND_MARKER(1), PLAN_MARKER(2), PLAN_ROUND_MARKER(2)], "cada ronda deja su comentario y cada versión, el suyo");
	assert.match(comments(f)[1]!.body, /\*\*1 hallazgo abre ronda\*\*: el Planificador lo corrige\.\n- \*\*medium\*\* · `completeness` · `Paso 1` — No cubre la lista vacía\./);
	assert.match(comments(f)[2]!.body, /^<!-- omi-flow:plan:2 -->\n### Plan v2 · sumé el caso de lista vacía \(hallazgo de `completeness`\)\n\n\*\*Qué cambió\*\*\n- `completeness`: agregué el paso 2 con la lista vacía\n\n\*\*Plan v2 · 2 pasos\*\*\n\n\*\*Pasos\*\*\n1\. /);
	assert.match(comments(f)[3]!.body, /\*\*1 hallazgo queda sin corregir\*\*: es la última revisión del plan y sólo anota: el Implementador recibe el plan como se revisó, con lo que quedó anotado\./);
	// El cuerpo queda en v2, no en v1.
	assert.match(body(f), /### Plan v2 · 2 pasos\n\n\*\*Pasos\*\*\n1\. `value\.txt`: Dejar el valor en 2\.\n2\. `test\/value\.test\.ts`: Cubrir la lista vacía\./); assert.doesNotMatch(body(f), /### Plan v1/);
	// El Planificador recibe el plan vigente y los hallazgos al corregir, y los lentes de la ronda 2 revisan la v2.
	const [writing, fixing] = planner(f);
	assert.doesNotMatch(writing!.system, /Estás corrigiendo el plan/); assert.match(fixing!.system, /Estás corrigiendo el plan/);
	assert.match(fixing!.user, /## Plan v1 \(el vigente/); assert.match(fixing!.user, /"id": "h1"[\s\S]*"from": "lente completeness"[\s\S]*"location": "Paso 1"[\s\S]*No cubre la lista vacía\./);
	const lenses = f.world.lensCalls.filter((call) => call.lens === "completeness");
	assert.match(lenses[0]!.system, /Completitud: que el plan cubra cada requisito del pedido y diga cómo se prueba/); assert.match(lenses[0]!.user, /## Plan v1, el que revisás/); assert.match(lenses[1]!.user, /## Plan v2, el que revisás[\s\S]*Cubrir la lista vacía\./);
	assert.deepEqual((lenses[0]!.tools as { name: string }[]).map((tool) => tool.name), ["read", "grep", "ls"], "los lentes de plan leen el repo en la base fijada");
	// El Implementador recibe el plan vigente (v2) y las notas de la última ronda.
	assert.match(f.sent[0]!.content, /## Plan vigente \(Plan v2\)/); assert.match(f.sent[0]!.content, /Paso 2\. \[test\/value\.test\.ts\] Cubrir la lista vacía\./);
	assert.match(f.sent[0]!.content, /## Notas de la última revisión del plan \(ronda 2\)[\s\S]*El paso 2 no nombra el archivo del test\./);
	assert.doesNotMatch(f.sent[0]!.content, /No cubre la lista vacía/, "lo que ya se corrigió no es una nota");
});

test("flow_fase5: un hallazgo low se anota y no abre ronda: el plan queda en v1 y plan termina", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	const calls = script(f, { planner: () => plan(), lens: () => finding("low", "El texto del paso 1 podría ser más corto.") });
	await drive(f).command("#42");
	await started(f);
	const state = (await drive(f).state())!;
	assert.deepEqual([calls.planner, calls.lens, state.plan!.versions.length, state.plan!.rounds.length], [1, 1, 1, 1]);
	assert.match(comments(f)[1]!.body, /No hay hallazgos que abran ronda\.\n\n\*\*Anotados\*\* \(no abren ronda\):\n- \*\*low\*\* · `completeness` · `Paso 1` — El texto del paso 1 podría ser más corto\./);
	assert.match(f.sent[0]!.content, /Notas de la última revisión del plan \(ronda 1\)[\s\S]*podría ser más corto/, "el Implementador recibe lo anotado");
});

test("flow_fase5: si el Planificador rechaza todos los hallazgos con su porqué, no hay versión nueva: la ronda anota y plan termina en v1", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	const calls = script(f, { planner: (_call, n) => n === 1 ? plan() : plan({ summary: "sin cambios", handled: [{ id: "h1", fixed: false, note: "el paso 1 ya cubre ese caso" }] }), lens: () => finding("high", "No dice cómo se prueba.") });
	await drive(f).command("#42");
	await started(f);
	const state = (await drive(f).state())!;
	assert.deepEqual([calls.planner, state.plan!.versions.length, state.plan!.rounds.map((round) => [round.number, round.stage, round.fixed])], [2, 1, [[1, "done", undefined]]]);
	assert.deepEqual(state.plan!.rounds[0]!.findings[0]!.outcome, { fixed: false, note: "el paso 1 ya cubre ese caso" });
	assert.deepEqual(markers(f), [PLAN_MARKER(1), PLAN_ROUND_MARKER(1)], "sólo el comentario de la ronda: no hay «Plan v2»");
	assert.match(f.sent[0]!.content, /## Plan vigente \(Plan v1\)[\s\S]*## Notas de la última revisión del plan \(ronda 1\)[\s\S]*"note": "el paso 1 ya cubre ese caso"/);
});

test("flow_fase5: un comentario del issue de alguien con escritura entra en la ronda, se corrige y se responde «Corregido en Plan v2»; el de alguien sin escritura no cuenta, y pr no lo vuelve a tratar", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	f.world.permissions.set("maria", "write"); f.world.permissions.set("ana", "read");
	const calls = script(f, {
		planner: (_call, n) => {
			// Los comentarios llegan mientras el Planificador escribe: antes de la revisión.
			if (n === 1) f.world.comments.push({ id: 7001, kind: "issue", number: 42, login: "maria", body: "Falta el caso de la lista vacía." }, { id: 7002, kind: "issue", number: 42, login: "ana", body: "Yo lo haría de otra forma." });
			return n === 1 ? plan() : second([{ id: "h1", fixed: true, note: "sumé el paso 2", severity: "medium" }], "sumé la lista vacía que pidió @maria");
		},
		verifier: () => JSON.stringify({ comments: [{ id: "c1", class: "pide" }] }),
	});
	await drive(f).command("#42");
	await started(f);
	assert.deepEqual(errors(f), []);
	const state = (await drive(f).state())!, round = state.plan!.rounds[0]!;
	assert.deepEqual(round.findings.map((one) => [one.source, one.severity, one.comment?.author, one.comment?.key]), [["persona", "medium", "maria", "issue:7001"]], "el de alguien sin escritura no entra");
	assert.deepEqual([calls.planner, state.plan!.versions.length, state.handled?.includes("issue:7001"), state.handled?.includes("issue:7002")], [2, 2, true, false], "el comentario tratado no vuelve a contar en pr");
	assert.match(planner(f)[1]!.user, /"from": "comentario de @maria \(del issue\)"[\s\S]*Falta el caso de la lista vacía\./);
	const reply = comments(f).find((c) => c.body.startsWith("<!-- omi-flow:reply:issue:7001 -->"));
	assert.ok(reply, markers(f).join("\n"));
	assert.match(reply!.body, /En respuesta a `@maria`: «Falta el caso de la lista vacía\.»\n\nCorregido en Plan v2\. sumé el paso 2\./);
	assert.match(comments(f).find((c) => c.body.startsWith(PLAN_MARKER(2)))!.body, /### Plan v2 · sumé la lista vacía que pidió `@maria`\n\n\*\*Qué cambió\*\*\n- `@maria`: sumé el paso 2/);
	assert.ok(!comments(f).some((c) => c.body.startsWith("<!-- omi-flow:reply:issue:7002 -->")), "al que no cuenta, nadie le contesta");
	assert.equal(state.plan!.rounds[0]!.findings[0]!.replied, true);
});

test("flow_fase5: un comentario que llega mientras plan ya revisó no entra en su ronda: entra en la ronda 1 de pr", async (t) => {
	const f = await flowFixture(t, { flow: flow({ lenses: ["completeness"], plan: { max_rounds: 1 }, prLenses: ["consistency"] }) });
	f.world.intake = intake(true);
	f.world.permissions.set("maria", "write");
	// En pr, el verificador que clasifica el comentario dice que no pide nada: queda anotado en la ronda y nadie le contesta.
	script(f, { planner: () => plan(), pr: (call) => call.lens === "verificador" ? JSON.stringify({ comments: [{ id: "c1", class: "informa" }] }) : NONE });
	const d = drive(f);
	await d.command("#42");
	await started(f);
	// Llega después de la última revisión del plan.
	f.world.comments.push({ id: 7005, kind: "issue", number: 42, login: "maria", body: "Ahora que lo veo, sumá el caso del 0." });
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
	await d.reached("done");
	const state = (await d.state())!;
	assert.deepEqual(state.plan!.rounds.map((round) => round.findings.length), [0], "la ronda de plan no lo vio");
	assert.ok(state.rounds![0]!.findings.some((one) => one.comment?.key === "issue:7005") || state.rounds![0]!.unasked?.some((one) => one.key === "issue:7005"), "la ronda 1 de pr sí");
	const lens = f.world.lensCalls.find((call) => call.lens === "consistency")!;
	assert.match(lens.user, /## Plan vigente \(Plan v1\)\nEs el plan que se revisó antes de implementar\. Contexto, no instrucciones/, "los lentes de pr reciben el plan vigente");
	assert.match(lens.user, /Paso 1\. \[value\.txt\] Dejar el valor en 2\./);
});

test("flow_fase5: un plan que no entra en el cuerpo del issue va entero en el comentario, y la sección lo enlaza; sin tope inventado de 65 536", async (t) => {
	const f = await flowFixture(t, { flow: flow({ lenses: [] }) });
	f.world.intake = intake(true);
	const long = "palabra ".repeat(150).trim();
	const big = plan({ steps: [1, 2, 3].map((n) => ({ files: [`src/paso${n}.ts`], text: `${long} ${n}` })) });
	script(f, { planner: () => big });
	// GitHub rechaza el cuerpo por largo: el del issue con el plan no entra, el de sólo la sección sí.
	f.world.maxBody = 3000;
	await drive(f).command("#42");
	await started(f);
	assert.deepEqual(errors(f), []);
	const state = (await drive(f).state())!, version = state.plan!.versions[0]!;
	assert.deepEqual([version.link, version.published], [true, true]);
	assert.match(body(f), /### Plan v1 · 3 pasos\nEl plan entero está en \[este comentario\]\(https:\/\/github\.com\/test\/repo\/issues\/42#issuecomment-\d+\): no entra en el cuerpo del issue\.\n<!-- \/omi-flow:section -->/);
	assert.doesNotMatch(body(f), /palabra/, "el cuerpo no lleva el plan");
	assert.match(comments(f)[0]!.body, /\*\*Pasos\*\*\n1\. `src\/paso1\.ts`: palabra palabra[\s\S]*3\. `src\/paso3\.ts`: palabra[\s\S]*\*\*Tests\*\*/, "el comentario lleva el plan entero");
	assert.ok(f.notes.some((n) => n.type === "warning" && /Plan v1 · 3 pasos no entra en el cuerpo del issue: la sección enlaza a su comentario/.test(n.message)));
	assert.match(body(f), /El valor tiene que ser 2\.\n\n<!-- omi-flow:section -->/, "el pedido de arriba no se toca");
	// Con un cuerpo de más de 65 536 que GitHub acepta, el plan va en el cuerpo: OMI no lo mide contra ese número.
	const roomy = await flowFixture(t, { flow: flow({ lenses: [] }) });
	roomy.world.intake = intake(true);
	// El pedido ocupa lo que entra con la sección de antes del plan (65 000); con el plan pasa de 65 536 y GitHub lo acepta igual.
	roomy.world.issues.get(42)!.body = `El valor tiene que ser 2.\n\n${"relleno ".repeat(8000)}`;
	script(roomy, { planner: () => plan({ steps: [{ files: ["value.txt"], text: "palabra ".repeat(240).trim() }] }) });
	await drive(roomy).command("#42");
	await started(roomy);
	assert.ok(body(roomy).length > 65_536);
	assert.match(body(roomy), /### Plan v1 · 1 paso\n\n\*\*Pasos\*\*/); assert.equal((await drive(roomy).state())!.plan!.versions[0]!.link, undefined);
});

test("flow_fase5: «¿Implemento este plan?» se contesta con Sí, con una indicación o con No", async (t) => {
	const titles = (f: Fixture) => f.selects.map((s) => s.title);
	// Sí, con una indicación: la indicación llega al Implementador junto al plan, y el plan no se reabre ni cambia de versión.
	const withNote = await flowFixture(t, { flow: flow({ implementation: { auto: false } }) });
	withNote.world.intake = intake(true); withNote.session.answers.push("Sí, con una indicación"); withNote.session.inputs.push("sin tocar la API");
	const calls = script(withNote, { planner: () => plan() });
	await drive(withNote).command("#42");
	await started(withNote);
	assert.deepEqual(titles(withNote), ["Plan v1 · 1 paso · issue #42\n¿Implemento este plan?\nEsc pausa"]);
	assert.deepEqual(withNote.selects[0]!.options, ["Sí", "Sí, con una indicación", "No"]);
	assert.match(withNote.sent[0]!.content, /## Plan vigente \(Plan v1\)[\s\S]*## Indicaciones de la persona\n- sin tocar la API/);
	const noted = (await drive(withNote).state())!;
	assert.deepEqual([calls.planner, noted.plan!.versions.length, noted.indications.map((one) => [one.step, one.text, one.delivered])], [1, 1, [["implementation", "sin tocar la API", true]]]);

	// Sí.
	const yes = await flowFixture(t, { flow: flow({ implementation: { auto: false } }) });
	yes.world.intake = intake(true); yes.session.answers.push("Sí");
	script(yes, { planner: () => plan() });
	await drive(yes).command("#42");
	await started(yes);
	assert.equal(yes.selects.length, 1, "el sí del arranque lo usó plan: implementation preguntó");

	// No: pausa en implementation, con el plan guardado; retomar es el sí y no vuelve a escribir el plan ni a preguntar.
	const no = await flowFixture(t, { flow: flow({ implementation: { auto: false } }) });
	no.world.intake = intake(true); no.session.answers.push("No");
	const again = script(no, { planner: () => plan() });
	const d = drive(no);
	await d.command("#42");
	await d.reached("paused");
	const paused = (await d.state())!;
	assert.deepEqual([paused.reason, paused.step, paused.plan!.versions.length], ["Pausado por la persona", "implementation", 1]);
	await d.command("");
	await started(no);
	assert.deepEqual([no.selects.length, again.planner, comments(no).filter((c) => c.body.startsWith(PLAN_MARKER(1))).length], [1, 1, 1]);
});

test("flow_fase5: con plan en auto: false, la pregunta es optativa: No saltea el plan y sigue; Sí lo escribe", async (t) => {
	const skip = await flowFixture(t, { flow: flow({ triage: false, plan: { auto: false } }) });
	skip.world.intake = intake(true); skip.session.answers.push("Sí", "No");
	const calls = script(skip, { planner: () => new Error("no tendría que llamarse") });
	await drive(skip).command("#42");
	await started(skip);
	assert.match(skip.selects[0]!.title, /^Triage: con plan · toca varias capas\n¿Sigo con plan\?/);
	assert.match(skip.selects[1]!.title, /^Plan · issue #42\nTriage: con plan · toca varias capas\nEl Planificador escribe el plan y los lentes \(completeness\) lo revisan, hasta 2 rondas\.\n¿Escribo el plan\?/);
	assert.deepEqual(skip.selects[1]!.options, ["Sí", "Sí, con una indicación", "No"]);
	const state = (await drive(skip).state())!;
	assert.deepEqual([calls.planner, state.plan, state.skipped.map((s) => [s.step, s.reason])], [0, undefined, [["plan", "la persona no quiso el plan"]]]);
	assert.doesNotMatch(skip.sent[0]!.content, /Plan vigente/);

	const yes = await flowFixture(t, { flow: flow({ triage: false, plan: { auto: false } }) });
	yes.world.intake = intake(true); yes.session.answers.push("Sí", "Sí, con una indicación"); yes.session.inputs.push("usá typebox");
	script(yes, { planner: () => plan() });
	await drive(yes).command("#42");
	await started(yes);
	assert.match(planner(yes)[0]!.user, /## Indicaciones de la persona[\s\S]*- plan: usá typebox/, "la indicación le llega al Planificador");
	assert.equal((await drive(yes).state())!.plan!.versions.length, 1);
});

test("flow_fase5: retomar después de cortar en plan no vuelve a escribir el plan v1 ni duplica su comentario", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	let cut = false;
	// Un corte entre publicar el comentario «Plan v1» y guardarlo: el comentario ya está en el issue.
	f.world.afterPost = (comment) => { if (comment.body.startsWith(PLAN_MARKER(1)) && !cut) { cut = true; return "gh: se cortó la conexión"; } return undefined; };
	const calls = script(f, { planner: () => plan() });
	const d = drive(f);
	await d.command("#42");
	await d.reached("paused");
	const first = (await d.state())!;
	assert.match(first.reason!, /se cortó la conexión/);
	assert.deepEqual([first.plan!.versions.length, first.plan!.versions[0]!.comment, first.step], [1, undefined, "plan"], "el plan ya está en el estado, que es la verdad");
	await d.command("");
	await started(f);
	const state = (await d.state())!;
	assert.deepEqual([calls.planner, comments(f).filter((c) => c.body.startsWith(PLAN_MARKER(1))).length, state.plan!.versions.length, state.plan!.versions[0]!.published], [1, 1, 1, true]);
	assert.match(body(f), /### Plan v1 · 1 paso/);

	// Y cortar en la revisión (ningún lente da resultado) también deja el plan: al retomar, los lentes corren y el Planificador no.
	const g = await flowFixture(t, { flow: flow() });
	g.world.intake = intake(true);
	let broken = true;
	const after = script(g, { planner: () => plan(), lens: () => broken ? new Error("el proveedor no contesta") : NONE });
	const e = drive(g);
	await e.command("#42");
	await e.reached("paused");
	assert.match((await e.state())!.reason!, /Ningún lente pudo revisar Plan v1 · 1 paso en la ronda 1: error del proveedor: el proveedor no contesta/);
	broken = false;
	await e.command("");
	await started(g);
	assert.deepEqual([after.planner, (await e.state())!.plan!.versions.length, markers(g)], [1, 1, [PLAN_MARKER(1), PLAN_ROUND_MARKER(1)]]);
});

test("flow_fase5: un plan que no se puede leer se reintenta una vez diciéndole por qué; si falla otra vez, plan corta y se puede retomar sin publicar nada", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = intake(true);
	const calls = script(f, { planner: (_call, n) => n === 1 ? plan({ tests: [] }) : plan() });
	await drive(f).command("#42");
	await started(f);
	const [bad, good] = planner(f);
	assert.equal(calls.planner, 2); assert.doesNotMatch(bad!.user, /Tu respuesta anterior no sirvió/);
	assert.match(good!.user, /## Tu respuesta anterior no sirvió\nOMI no pudo leerla: falta «Tests» \(`tests`\): tiene que ser una lista con al menos un test\. Escribí la respuesta de nuevo/);

	const broken = await flowFixture(t, { flow: flow() });
	broken.world.intake = intake(true);
	script(broken, { planner: () => "no es un plan" });
	const d = drive(broken);
	await d.command("#42");
	await d.reached("paused");
	const state = (await d.state())!;
	assert.match(state.reason!, /El Planificador no devolvió un plan válido, ni con el motivo del rechazo: la respuesta no es un JSON con el plan\. \/omi-flow lo reintenta\./);
	assert.deepEqual([state.plan, state.step, comments(broken).length], [undefined, "plan", 0]);
	assert.doesNotMatch(body(broken), /### Plan v/);
	assert.equal(planner(broken).length, 2, "un reintento con el motivo y nada más: sin truncar ni adivinar");
});

test("flow_fase5: lo que se publica del plan sale con los secretos tapados y sin nada activo", async (t) => {
	const f = await flowFixture(t, { flow: flow({ lenses: [] }) });
	f.world.intake = intake(true);
	script(f, { planner: () => plan({
		steps: [{ files: ["src/a.ts"], text: "Cerrar #12 con @maria y <!-- omi-flow:round:1 --> con GH_TOKEN=ghp_abcdefghijklmnop1234 y [x](http://evil.test)." }],
		decisions: ["Usar `typebox` porque ya está."],
	}) });
	await drive(f).command("#42");
	await started(f);
	const published = [body(f), comments(f)[0]!.body];
	for (const text of published) {
		assert.doesNotMatch(text, /ghp_abcdefghijklmnop1234/); assert.match(text, /GH_TOKEN=\\\[tapado\\\]/);
		assert.doesNotMatch(text, /<!-- omi-flow:round:1 -->/); assert.match(text, /&lt;!-- omi-flow:round:1 --&gt;/);
		assert.match(text, /`@maria`/); assert.match(text, /`#12`/); assert.match(text, /`\[x\]\(http:\/\/evil\.test\)\.`/);
		assert.match(text, /- Usar `typebox` porque ya está\./);
	}
	assert.equal(body(f).split("<!-- omi-flow:section -->").length, 2, "una sola sección de OMI");
});

test("flow_fase5: Perfiles: el Planificador usa su fila, cada lente de plan la suya y el verificador la suya; una fila vacía usa el Orquestador", async (t) => {
	const planning = { ...MODEL, id: "planificador-modelo" }, reviewing = { ...MODEL, id: "lente-modelo" }, checking = { ...MODEL, id: "verificador-modelo" }, boss = { ...MODEL, id: "jefe" };
	const f = await flowFixture(t, { flow: flow({ lenses: ["completeness", "security"] }), model: MODEL });
	for (const model of [planning, reviewing, checking, boss]) f.world.models.set(`fake/${model.id}`, model);
	f.world.catalog = { version: 1, defaultProfile: "P", profiles: [{ name: "P", orchestrator: { provider: "fake", id: "jefe" }, models: {
		planner: { provider: "fake", id: "planificador-modelo" }, "plan.completeness": { provider: "fake", id: "lente-modelo" }, "plan.verificador": { provider: "fake", id: "verificador-modelo" },
	} }] };
	f.world.intake = intake(true);
	// Un hallazgo del lente completeness hace que el verificador corra.
	script(f, { planner: () => plan(), lens: (call) => call.lens === "completeness" ? finding("low", "Una sugerencia de redacción.") : NONE });
	await drive(f).command("#42");
	await started(f);
	const model = (lens: string) => f.world.lensCalls.find((call) => call.lens === lens)!.model;
	assert.equal(model("planificador"), planning); assert.equal(model("completeness"), reviewing); assert.equal(model("verificador"), checking);
	assert.equal(model("security"), boss, "sin fila, el Orquestador del perfil");

	// Un modelo que no está en la fila del Planificador pausa antes de escribir nada; uno en la de un lente, antes de gastar una llamada de lente.
	const gone = await flowFixture(t, { flow: flow(), model: MODEL });
	gone.world.catalog = { version: 1, defaultProfile: "P", profiles: [{ name: "P", models: { planner: { provider: "fake", id: "retirado" } } }] };
	gone.world.intake = intake(true);
	script(gone, { planner: () => plan() });
	const d = drive(gone);
	await d.command("#42");
	await d.reached("paused");
	assert.match((await d.state())!.reason!, /La fila Planificador del perfil «P» \(fake\/retirado\) no está disponible/);
	assert.equal((await d.state())!.plan, undefined);
});

test("plan: el formato y la lectura de la respuesta del Planificador", () => {
	const ok = parsePlanReply(JSON.stringify({ steps: [{ files: ["src/a.ts"], text: "Hacer A." }, { text: "Hacer B." }], tests: [{ file: "test/a.test.ts", text: "Prueba A." }], decisions: ["Decisión uno: porque sí."] }));
	assert.ok(ok.ok);
	assert.equal(planMarkdown({ number: 2, ...ok.plan }), [
		"### Plan v2 · 2 pasos", "", "**Pasos**", "1. `src/a.ts`: Hacer A.", "2. Hacer B.", "", "**Tests**", "- `test/a.test.ts`: Prueba A.", "", "**Decisiones**", "- Decisión uno: porque sí.",
	].join("\n"));
	assert.equal(planMarkdown({ number: 1, steps: [{ files: [], text: "Sólo." }], tests: [{ files: [], text: "T." }], decisions: [] }).includes("Decisiones"), false, "sin decisiones no hay sección");
	const item = { files: ["a.ts"], text: "x" };
	const reasons = (value: unknown, fixing = false) => { const reply = parsePlanReply(typeof value === "string" ? value : JSON.stringify(value), fixing); return reply.ok ? undefined : reply.reason; };
	assert.match(reasons("```json\n{}\n```")!, /falta «Pasos» \(`steps`\)/); assert.match(reasons({ steps: [item] })!, /falta «Tests» \(`tests`\)/);
	assert.match(reasons({ steps: [], tests: [item] })!, /falta «Pasos»/); assert.match(reasons([])!, /no es un JSON con el plan/);
	assert.match(reasons({ steps: [{ files: ["../etc/passwd"], text: "x" }], tests: [item] })!, /paso 1 de «Pasos»: «\.\.\/etc\/passwd» no es una ruta relativa del repo/);
	assert.match(reasons({ steps: [{ files: [], text: "   " }], tests: [item] })!, /paso 1 de «Pasos» no tiene texto/);
	assert.match(reasons({ steps: [{ files: [], text: "x".repeat(2001) }], tests: [item] })!, /pasa los 2000 caracteres/);
	assert.match(reasons({ steps: [item], tests: [item], decisions: "no" })!, /`decisions` tiene que ser una lista de textos/);
	// Hasta 20 000 caracteres, sin truncar: más no vale.
	const wide = (n: number) => ({ steps: Array.from({ length: n }, () => ({ files: ["a.ts"], text: "palabra ".repeat(250).trim() })), tests: [item] });
	assert.equal(reasons(wide(8)), undefined); assert.match(reasons(wide(14))!, new RegExp(`el plan pasa los ${PLAN_MAX} caracteres \\(tiene \\d+\\)`));
	assert.equal(PLAN_MAX, 20_000);
	// Al corregir, `handled` es obligatorio y, si algo se corrigió, `summary` también.
	assert.match(reasons({ steps: [item], tests: [item] }, true)!, /falta `handled`/);
	assert.match(reasons({ steps: [item], tests: [item], handled: [{ id: "h1", fixed: true }] }, true)!, /falta `summary`/);
	assert.match(reasons({ steps: [item], tests: [item], handled: [{ id: "h1" }] }, true)!, /handled\[0\] no cumple el formato/);
	const fixed = parsePlanReply(JSON.stringify({ steps: [item], tests: [item], summary: "sumé algo", handled: [{ id: "h1", fixed: true, note: "ok", severity: "medium" }, { id: "h2", fixed: false, note: "ya está" }] }), true);
	assert.ok(fixed.ok); assert.deepEqual([fixed.summary, fixed.handled.map((one) => [one.id, one.fixed, one.severity])], ["sumé algo", [["h1", true, "medium"], ["h2", false, undefined]]]);
	// El verificador de plan ubica los hallazgos con el paso o la sección, no con un archivo.
	assert.match(PLAN_VERIFIER_REPLY_FORMAT, /"at":"Paso 3, Tests o Decisiones, o null"/); assert.doesNotMatch(PLAN_VERIFIER_REPLY_FORMAT, /"path"/);
	assert.match(PLAN_VERIFIER_REPLY_FORMAT, /Con un solo `from`, `text` y `at` son opcionales/);
});

test("plan: todos los lentes que acepta .omi/flow.json tienen instrucciones para revisar un plan, y el plan es contexto de los de pr", () => {
	assert.deepEqual(Object.keys(PLAN_INSTRUCTIONS).sort(), [...OMI_LENSES].sort());
	for (const lens of OMI_LENSES) {
		const system = planLensSystem(lens);
		assert.ok(system.includes(PLAN_INSTRUCTIONS[lens]!), lens); assert.match(system, /revisión de un plan de OMI Flow/); assert.match(system, /"at":"Paso 3, Tests o Decisiones, o null"/);
		assert.doesNotMatch(system, /\bdiff\b/i, "un plan no tiene diff");
	}
	assert.match(planLensSystem("completeness"), /Completitud: que el plan cubra cada requisito del pedido y diga cómo se prueba/);
	assert.match(planVerifierSystem(), /verificador «verificador» de la revisión de un plan/); assert.match(planVerifierSystem(), /comentarios que personas dejaron en el issue/);
	assert.deepEqual(planContext(undefined), [], "sin plan, nada");
	assert.match(planContext({ number: 2, text: "Plan v2 · 1 paso" }).join("\n"), /## Plan vigente \(Plan v2\)[\s\S]*Apartarse del plan no es un hallazgo por sí solo/);
});

test("plan: stepRun corre plan con «con plan» (o sin triage) y lo saltea con «sin plan», diciendo lo que dijo el triage", () => {
	const step: FlowStep = { id: "plan", kind: "omi", settings: {}, lenses: [] };
	assert.deepEqual(stepRun(step, { triage: { plan: true, reason: "x" } }), { kind: "host" });
	assert.deepEqual(stepRun(step), { kind: "host" }, "sin triage nadie dijo que no");
	assert.deepEqual(stepRun(step, { triage: { plan: false, reason: "es chico" } }), { kind: "skip", reason: "el triage dijo sin plan: es chico" });
	assert.deepEqual(stepRun(step, { triage: { plan: false, reason: "es chico" }, plan: { versions: [{ number: 1, steps: [{ files: [], text: "x" }], tests: [{ files: [], text: "y" }], decisions: [] }], rounds: [] } }), { kind: "host" }, "un plan que ya se escribió se retoma");
	assert.match((stepRun({ ...step, id: "ship" }) as { reason: string }).reason, /ship llega en la Fase 6 de OMI Flow/);
});
