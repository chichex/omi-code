import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { decide, needsAnswer, parseInferences, recommended } from "../src/flow/disambiguation.ts";
import { sameRequest, SECTION_BEGIN, SECTION_END, sectionBlock, splitIssueBody, withSection } from "../src/flow/issue-section.ts";
import { readFlowState, type FlowState } from "../src/flow/state.ts";
import { parseTriage } from "../src/flow/triage.ts";
import { QuestionBatchPrompt } from "../src/tui/questions/prompt.ts";
import { GATE, MODEL, drive, flowFixture, load, toolTexts, until, useTools, type Fixture, type GhComment, type LensCall } from "./helpers/flow.ts";

// #169, Fase 4 de #133: `disambiguation` pregunta sólo lo que está bajo el umbral, `triage` dice si hace falta un plan, y el issue lleva la sección de OMI.
// Git real con un origin bare, `gh` y el modelo falsos: lo que contestan la exploración, las inferencias y el triage sale de cada test.
type Driver = ReturnType<typeof drive>;
const TYPO = "arreglá el typo del README";
const common = { exploration: "El typo está en `README.md:12`; no hay otro lugar con ese texto.", triage: { plan: false, reason: "es un cambio de una línea en `README.md`" } };
const inferences = (...items: { kind: "what" | "how"; text: string; confidence: number; options?: { label: string; description?: string }[] }[]) =>
	JSON.stringify({ inferences: items.map((item) => ({ options: [{ label: "Lo recomendado", description: "Lo que OMI haría" }, { label: "Lo otro", description: "La alternativa" }], ...item })) });
/** Qué contesta cada llamada de `disambiguation` y `triage`. */
const replies = (found = inferences(), triage: Record<string, unknown> = common.triage) => ({ lens }: LensCall) => lens === "exploración" ? common.exploration : lens === "inferencias" ? found : JSON.stringify(triage);
/** El flow.json con `disambiguation`, `triage` (si hay), `implementation` y `pr`, sin lentes. */
function flow(options: { triage?: Record<string, unknown> | false; what?: number; how?: number; implementation?: Record<string, unknown>; pr?: Record<string, unknown>; lenses?: string[] } = {}) {
	const pr = { id: "pr", settings: { auto: true, ...options.pr }, ...(options.lenses ? { lenses: options.lenses.map((id) => ({ id })) } : {}) };
	return {
		version: 1, settings: { confidence: { what: options.what ?? 80, how: options.how ?? 80 } },
		steps: [{ id: "disambiguation" }, ...(options.triage === false ? [] : [{ id: "triage", settings: options.triage ?? { auto: true } }]), { id: "implementation", settings: { auto: true, gates: [GATE], ...options.implementation } }, pr],
	};
}
const gitDir = (f: Fixture) => join(f.root, ".git");
const created = (f: Fixture) => f.world.calls.filter((args) => args[0] === "issue" && args[1] === "create").length;
const errors = (f: Fixture) => f.notes.filter((n) => n.type === "error").map((n) => n.message);
const calls = (f: Fixture, lens: string) => f.world.intakeCalls.filter((call) => call.lens === lens);
/** El estado provisorio del flujo sin issue, si hay. */
async function draft(f: Fixture): Promise<FlowState | undefined> {
	const [file] = (await readdir(join(gitDir(f), "omi", "flow")).catch(() => [])).filter((name) => /^draft-.*\.json$/.test(name));
	return file ? readFlowState(gitDir(f), file.slice("draft-".length, -".json".length)) : undefined;
}
/** Las preguntas de `disambiguation` abiertas: son tandas de `omi_ask`, un panel de la pantalla. */
const asking = (f: Fixture) => f.panels.filter((panel) => panel.open && panel.component instanceof QuestionBatchPrompt);
/** Espera la pregunta número `count` y le manda estas teclas, como la persona. */
async function answer(f: Fixture, count: number, ...keys: string[]) {
	await until(() => f.panels.filter((panel) => panel.component instanceof QuestionBatchPrompt).length >= count && asking(f).length > 0, `la pregunta ${count}`);
	const panel = asking(f).at(-1)!;
	for (const key of keys) panel.press(key);
	return panel;
}
const typed = (text: string) => [...text];
/** Hasta que el Implementador tiene el turno (el flujo pasó por disambiguation y triage). */
const started = (f: Fixture, count = 1) => until(() => f.sent.length === count, "el arranque del Implementador", 30000, async () => JSON.stringify({ avisos: f.notes.slice(-6).map((n) => n.message.slice(0, 200)), draft: (await draft(f))?.reason }));
/** Con el Implementador en su turno: deja value en 2 y cierra el step. */
async function implement(d: Driver) {
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Listo." });
	await d.settle();
}
const paused = async (f: Fixture, why: string) => { await until(async () => (await draft(f))?.status === "paused" && f.statuses.at(-1)?.endsWith("pausado") === true, why); };

test("flow_fase4: un pedido claro no pregunta nada, crea el issue recién al terminar disambiguation y el triage dice sin plan; el cuerpo lo muestra con el pedido arriba, tal cual", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	const seen: number[] = [];
	// Mientras corren la exploración y las inferencias todavía no hay issue ni worktree.
	f.world.intake = (call) => { seen.push(created(f)); return replies()(call); };
	const d = drive(f);
	await d.command(TYPO);
	await started(f);
	assert.deepEqual(seen.slice(0, 2), [0, 0], "el issue no se crea al arrancar");
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), (await d.state(43))!.worktree, "con el issue sale el worktree y la sesión se ata a él");
	const anchors = f.session.entries.filter((entry) => entry.customType === "omi-flow").map((entry) => entry.data as { draft?: string; issue?: number });
	assert.deepEqual([anchors[0]!.draft !== undefined, anchors.at(-1)], [true, { issue: 43, commonDir: gitDir(f) }], "la sesión se ata primero al pedido provisorio y después al issue");
	assert.equal(created(f), 1); assert.deepEqual(errors(f), []);
	assert.equal(f.selects.length, 0, "nada bajo el umbral: no pregunta"); assert.equal(asking(f).length + f.panels.filter((panel) => panel.component instanceof QuestionBatchPrompt).length, 0);
	assert.equal(await draft(f), undefined, "el estado provisorio pasó a <N>.json");
	const state = (await d.state(43))!, body = f.world.issues.get(43)!.body;
	assert.deepEqual([state.issue.number, state.step, state.branch, state.triage], [43, "implementation", "omi/43-arregla-el-typo-del-readme", { plan: false, reason: "es un cambio de una línea en `README.md`", published: true }]);
	assert.deepEqual([calls(f, "exploración").length, calls(f, "inferencias").length, calls(f, "triage").length], [1, 1, 1]);
	assert.ok(body.startsWith(`${TYPO}\n\n${SECTION_BEGIN}\n`), body);
	assert.equal(splitIssueBody(body).request, TYPO, "el pedido queda arriba, tal cual");
	assert.match(body, /El pedido estaba claro: OMI no tuvo nada que suponer\./);
	assert.match(body, /### Triage\n\*\*Sin plan\*\* · es un cambio de una línea en `README\.md`\n/, "el cuerpo muestra el triage");
	assert.ok(body.trimEnd().endsWith(SECTION_END));
	assert.match(f.world.issues.get(43)!.title, /^arreglá el typo del README$/);
	// Lo que recibe el Implementador: el pedido y, con nada que suponer, ninguna inferencia.
	assert.match(f.sent[0]!.content, /arreglá el typo del README/); assert.doesNotMatch(f.sent[0]!.content, /Inferencias resueltas/);
	assert.match(calls(f, "exploración")[0]!.system, /OMI Flow · exploración/); assert.deepEqual((calls(f, "exploración")[0]!.tools as { name: string }[]).map((tool) => tool.name), ["read", "grep", "ls"], "la exploración lee el repo con las tools de los lentes");
	assert.equal(calls(f, "inferencias")[0]!.tools, undefined, "las inferencias no tienen tools");
	assert.match(calls(f, "inferencias")[0]!.user, /El typo está en `README\.md:12`/, "reciben el pedido y la exploración");
	assert.match(calls(f, "triage")[0]!.system, /sin plan/i);
});

test("flow_fase4: la exploración lee el repo en la base fijada, no lo que hay sin commitear; con el issue creado el worktree se lleva esos cambios", async (t) => {
	const f = await flowFixture(t, { flow: flow(), dirty: { "value.txt": "99\n" } });
	f.world.intake = (call) => call.lens === "exploración" && call.messages.length === 1 ? useTools({ name: "read", arguments: { path: "value.txt" } }, { name: "grep", arguments: { pattern: "^1$" } }, { name: "ls", arguments: {} }) : replies()(call);
	const d = drive(f);
	await d.command(TYPO);
	await started(f);
	const [first, second] = calls(f, "exploración");
	assert.equal(calls(f, "exploración").length, 2, "una vuelta con tools y la respuesta"); assert.deepEqual(first!.attempt + second!.attempt, 3);
	const [read, grep, ls] = toolTexts(second!);
	assert.match(read!, /^value\.txt \(líneas 1 a 1 de 1\)\n1: 1$/, "lee el archivo como está en origin/main"); assert.match(grep!, /value\.txt:1: 1/); assert.match(ls!, /value\.txt/);
	assert.ok(![read, grep, ls].some((text) => text!.includes("99")), "lo que no está commiteado no se ve");
	const state = (await d.state(43))!;
	assert.equal(await readFile(join(state.worktree, "value.txt"), "utf8"), "99\n", "el worktree sale con el issue y se lleva lo que tenía el repo principal");
	assert.ok(f.notes.some((n) => n.type === "warning" && /Llevé 1 archivo sin commitear del repo principal al worktree: value\.txt/.test(n.message)));
});

test("flow_fase4: con what: 90 y how: 60, una inferencia what de 75 pregunta y una how de 75 se decide y se anota; la respuesta llega al Implementador y a la sección", async (t) => {
	const f = await flowFixture(t, { flow: flow({ what: 90, how: 60 }) });
	f.world.intake = replies(inferences(
		{ kind: "what", text: "¿El botón va en el header?", confidence: 75, options: [{ label: "En el header", description: "Arriba, junto al logo" }, { label: "En el footer", description: "Abajo" }] },
		{ kind: "how", text: "¿Uso zod o typebox?", confidence: 75, options: [{ label: "typebox", description: "Lo que ya usa el repo" }, { label: "zod", description: "Otra dependencia" }] },
	));
	const d = drive(f);
	await d.command("agregá un botón de exportar");
	const panel = await answer(f, 1, "2");
	assert.equal(panel.open, false, "elegir una opción responde la pregunta");
	await started(f);
	assert.equal(f.panels.filter((p) => p.component instanceof QuestionBatchPrompt).length, 1, "sólo la inferencia bajo el umbral pregunta");
	const state = (await d.state(43))!;
	assert.deepEqual(state.intake!.inferences!.map((i) => [i.kind, i.confidence, i.resolution]), [["what", 75, { by: "person", choice: "En el footer" }], ["how", 75, { by: "omi", choice: "typebox" }]]);
	// El Implementador recibe las dos, con quién resolvió cada una.
	const kickoff = f.sent[0]!.content;
	assert.match(kickoff, /## Inferencias resueltas/);
	assert.match(kickoff, /"kind": "qué"[\s\S]*"resolved_by": "la persona",\s*"answer": "En el footer"/); assert.match(kickoff, /"kind": "cómo"[\s\S]*"resolved_by": "OMI",\s*"answer": "typebox"/);
	// Y quedan en la sección del issue, con lo que contestó la persona y lo que decidió OMI.
	const body = f.world.issues.get(43)!.body;
	assert.match(body, /- \*\*Qué\*\* \(75 %\): ¿El botón va en el header\? → la persona contestó: En el footer/);
	assert.match(body, /- \*\*Cómo\*\* \(75 %\): ¿Uso zod o typebox\? → OMI decidió: typebox/);
	assert.ok(body.startsWith("agregá un botón de exportar\n\n"));
	// Las que lee el triage también.
	assert.match(calls(f, "triage")[0]!.user, /"answer": "En el footer"/);
	assert.match(calls(f, "inferencias")[0]!.system, /Lo que el pedido dice explícitamente vale 100/);
	assert.match(calls(f, "inferencias")[0]!.system, /irreversible[^\n]*baja la confianza del cómo/); assert.match(calls(f, "inferencias")[0]!.system, /más de 90/);
	assert.ok(f.notes.some((n) => /OMI decidió una inferencia con la recomendada: ¿Uso zod o typebox\? → typebox/.test(n.message)));
});

test("flow_fase4: «Escribir otra respuesta» también llega al Implementador y a la sección", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = replies(inferences({ kind: "what", text: "¿Dónde va el botón?", confidence: 40 }));
	const d = drive(f);
	await d.command("agregá un botón de exportar");
	// Dos opciones y, después, «Escribir otra respuesta»: la tercera fila abre el campo.
	const panel = await answer(f, 1, "3", ...typed("En la barra lateral"));
	assert.equal(panel.open, true, "escribiendo, la pregunta sigue abierta");
	panel.press("\r");
	await started(f);
	assert.deepEqual((await d.state(43))!.intake!.inferences![0]!.resolution, { by: "person", choice: "En la barra lateral" });
	assert.match(f.sent[0]!.content, /"answer": "En la barra lateral"/);
	assert.match(f.world.issues.get(43)!.body, /→ la persona contestó: En la barra lateral/);
});

test("flow_fase4: Esc en una pregunta pausa sin crear el issue; /omi-flow la retoma en la misma pregunta y lo ya contestado no se vuelve a preguntar", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = replies(inferences({ kind: "what", text: "Primera duda", confidence: 30 }, { kind: "how", text: "Segunda duda", confidence: 30 }));
	const d = drive(f);
	await d.command("hacé algo con el login");
	await answer(f, 1, "1");
	const second = await answer(f, 2, "\x1b");
	assert.equal(second.open, false);
	await paused(f, "la pausa en la segunda pregunta");
	const stopped = (await draft(f))!;
	assert.equal(stopped.reason, "Se cerró la pregunta sin responder"); assert.equal(stopped.issue.number, 0, "todavía no hay issue");
	assert.deepEqual(stopped.intake!.inferences!.map((i) => i.resolution?.by), ["person", undefined], "lo contestado queda en el estado");
	assert.equal(created(f), 0, "Esc no crea el issue"); assert.deepEqual([...f.world.issues.keys()], [42]);
	assert.equal(f.link.root({ sessionManager: f.ctx.sessionManager }), undefined, "todavía no hay worktree: la sesión sigue en el repo principal");
	// /omi-flow status lo muestra.
	await d.command("status");
	assert.match(f.notes.at(-1)!.message, /^Flujo nuevo \(todavía sin issue: se crea al terminar disambiguation\) · pausado · step disambiguation\nMotivo: Se cerró la pregunta sin responder\nPreguntas sin contestar: 1/);
	assert.doesNotMatch(f.notes.at(-1)!.message, /Worktree/);
	// /omi-flow, en la misma sesión, vuelve a la segunda pregunta: la primera ya está contestada.
	await d.command("");
	await answer(f, 3, "2");
	await started(f);
	assert.equal(f.panels.filter((p) => p.component instanceof QuestionBatchPrompt).length, 3, "dos veces la segunda y una la primera");
	assert.deepEqual([calls(f, "exploración").length, calls(f, "inferencias").length], [1, 1], "retomar no vuelve a explorar ni a inferir");
	assert.equal(created(f), 1); assert.equal(await draft(f), undefined);
	assert.deepEqual((await d.state(43))!.intake!.inferences!.map((i) => i.resolution?.choice), ["Lo recomendado", "Lo otro"]);
});

test("flow_fase4: /omi-flow #N toma el cuerpo y los comentarios del issue, sin los de OMI ni los de alguien sin escritura, y actualiza su sección sin tocar el pedido", async (t) => {
	const f = await flowFixture(t, { flow: flow({ triage: false }) });
	f.world.permissions.set("maria", "write"); f.world.permissions.set("curioso", "read");
	f.world.comments.push(
		{ id: 7001, kind: "issue", number: 42, login: "maria", body: "ojo con los negativos" },
		{ id: 7002, kind: "issue", number: 42, login: "curioso", body: "yo opino otra cosa" },
		{ id: 7003, kind: "issue", number: 42, login: "omi-user", body: "<!-- omi-flow:round:1 -->\nuna ronda de OMI" },
		{ id: 7004, kind: "issue", number: 42, login: "bot-app", body: "coverage 80%", bot: true },
	);
	f.world.intake = replies(inferences({ kind: "how", text: "¿Con o sin test?", confidence: 95 }));
	const original = f.world.issues.get(42)!.body;
	const d = drive(f);
	await d.command("#42");
	await started(f);
	const user = calls(f, "exploración")[0]!.user;
	assert.match(user, /## Pedido \(el issue #42\)[\s\S]*El valor tiene que ser 2\./); assert.match(user, /@maria[\s\S]*ojo con los negativos/);
	for (const ignored of ["yo opino otra cosa", "una ronda de OMI", "coverage 80%"]) assert.ok(!user.includes(ignored), ignored);
	const state = (await d.state())!;
	assert.deepEqual(state.intake!.comments.map((c) => [c.id, c.author, c.text]), [[7001, "maria", "ojo con los negativos"]]);
	assert.deepEqual(state.handled, ["issue:7001"], "lo que ya es parte del pedido no vuelve a entrar como hallazgo de pr");
	assert.equal(created(f), 0, "no crea otro issue");
	const body = f.world.issues.get(42)!.body;
	assert.ok(body.startsWith(`${original}\n\n${SECTION_BEGIN}`), "el pedido de arriba queda byte a byte");
	assert.equal(splitIssueBody(body).request, original);
	assert.match(body, /\(95 %\): ¿Con o sin test\? → OMI decidió: Lo recomendado/);
	assert.match(f.sent[0]!.content, /## Comentarios del issue[\s\S]*ojo con los negativos/); assert.match(f.sent[0]!.content, /"answer": "Lo recomendado"/);
	// Un segundo flujo sobre el mismo issue reescribe la sección entera, no la repite.
	const again = withSection(body, sectionBlock({ ...state, intake: { ...state.intake!, inferences: [] } }));
	assert.equal(again.split(SECTION_BEGIN).length, 2); assert.ok(again.startsWith(original));
});

test("flow_fase4: cerrar OMI con una pregunta abierta deja el pedido sin issue pausado, y /omi-flow lo retoma al volver", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = replies(inferences({ kind: "what", text: "Primera duda", confidence: 30 }));
	const first = drive(f);
	await first.command("hacé algo con el login");
	await answer(f, 1);
	await first.emit("session_shutdown", {});
	await until(async () => (await draft(f))?.status === "paused", "la pausa al cerrar");
	assert.equal((await draft(f))!.reason, "La sesión de OMI se cerró con el flujo corriendo"); assert.equal(created(f), 0);
	// OMI se abre de nuevo sobre la misma sesión: sigue atada al pedido provisorio.
	const reopened = await load(f), second = drive(f, reopened);
	await second.emit("session_start", { reason: "resume" });
	await second.command("");
	await answer(f, 2, "1");
	await started(f);
	assert.equal(created(f), 1); assert.equal(calls(f, "inferencias").length, 1, "no vuelve a inferir");
	assert.equal((await second.state(43))!.intake!.inferences![0]!.resolution?.by, "person");
});

test("flow_fase4: el pedido de un issue con CRLF queda byte a byte al escribir la sección", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	const original = "Que value valga 2\r\ncon CRLF\r\n";
	f.world.issues.set(42, { title: "Que value valga 2", body: original });
	const d = drive(f);
	await d.command("#42");
	await started(f);
	assert.ok(f.world.issues.get(42)!.body.startsWith(`${original}\n${SECTION_BEGIN}\n`), "los bytes de arriba, con su CRLF, no se tocan");
	assert.equal((await d.state())!.intake!.request, "Que value valga 2\ncon CRLF", "el estado guarda el pedido como lo lee el resto: sin controles");
});

test("flow_fase4: /omi-flow sin texto y sin flujo pausado toma el chat de la sesión como pedido", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	const d = drive(f);
	await d.command("");
	assert.match(errors(f).at(-1)!, /no tiene un flujo pausado ni una conversación/); assert.equal(created(f), 0);
	// Los mensajes de la persona y las respuestas del modelo; no las tools ni lo que no es texto.
	const chat = [
		{ type: "message", id: "m1", message: { role: "user", content: "che, el README tiene un typo en la línea 12" } },
		{ type: "message", id: "m2", message: { role: "assistant", content: [{ type: "thinking", thinking: "pienso" }, { type: "text", text: "Lo veo: dice «teh» en vez de «the»." }, { type: "toolCall", id: "t", name: "read", arguments: {} }] } },
		{ type: "message", id: "m3", message: { role: "toolResult", content: [{ type: "text", text: "SALIDA DE UNA TOOL" }] } },
		{ type: "message", id: "m4", message: { role: "user", content: "dale, arreglalo. Mi token es GH_TOKEN=ghp_abcdefghijklmnop1234" } },
	];
	f.session.entries.push(...(chat as never[]));
	await d.command("");
	await started(f);
	const user = calls(f, "exploración")[0]!.user;
	assert.match(user, /## Pedido \(el chat de esta sesión\)/);
	for (const wanted of ["che, el README tiene un typo en la línea 12", "Lo veo: dice «teh» en vez de «the».", "dale, arreglalo"]) assert.ok(user.includes(wanted), wanted);
	for (const ignored of ["pienso", "SALIDA DE UNA TOOL", "ghp_abcdefghijklmnop1234"]) assert.ok(!user.includes(ignored), ignored);
	const issue = f.world.issues.get(43)!;
	assert.equal(issue.title, "che, el README tiene un typo en la línea 12");
	assert.match(issue.body, /^Pedido tomado del chat de la sesión de OMI\.\n\n\*\*Persona\*\*\n\n```\nche, el README tiene un typo/);
	assert.doesNotMatch(issue.body, /ghp_/);
	assert.equal((await d.state(43))!.intake!.source, "chat");
});

test("flow_fase4: el sí del arranque: con triage en auto true, implementation no pregunta; con auto false, triage pregunta por su resultado e implementation también", async (t) => {
	const quiet = await flowFixture(t, { flow: flow({ triage: { auto: true }, implementation: { auto: false } }) });
	await drive(quiet).command("#42");
	await started(quiet);
	assert.equal(quiet.selects.length, 0, "arrancar es el sí a implementation: triage con auto true no pregunta");

	const asks = await flowFixture(t, { flow: flow({ triage: { auto: false }, implementation: { auto: false } }) });
	asks.world.intake = replies();
	asks.session.answers.push("Sí", "Sí");
	await drive(asks).command("#42");
	await started(asks);
	assert.equal(asks.selects.length, 2);
	assert.match(asks.selects[0]!.title, /^Triage: sin plan · es un cambio de una línea en `README\.md`\n¿Sigo sin plan\?/); assert.deepEqual(asks.selects[0]!.options, ["Sí", "No"]);
	assert.match(asks.selects[1]!.title, /^Implementación · issue #42\n[^\n]*\n¿Implemento el pedido\?/);
	assert.equal(asks.world.pulls.length, 0);
});

test("flow_fase4: con el .omi/flow.json de este repo, triage no pregunta y /omi-flow #N sigue implementando sin preguntar", async (t) => {
	const own = JSON.parse(await readFile(new URL("../.omi/flow.json", import.meta.url), "utf8")) as { steps: { id: string; settings?: Record<string, unknown> }[] };
	assert.deepEqual(own.steps.slice(0, 3).map((step) => step.id), ["disambiguation", "triage", "implementation"], "triage va después de disambiguation");
	assert.deepEqual(own.steps[1], { id: "triage", settings: { auto: true } });
	const implementation = own.steps[2]!;
	assert.equal(implementation.settings!.auto, false, "implementation sigue pidiendo confirmación: arrancar es ese sí");
	// Los comandos del repo (npm ci, typecheck y test) no corren en el repo de prueba.
	implementation.settings = { ...implementation.settings, setup: [], gates: [GATE] };
	const f = await flowFixture(t, { flow: own });
	await drive(f).command("#42");
	await started(f);
	assert.equal(f.selects.length, 0, "ni el triage ni implementation preguntan");
	assert.deepEqual((await readFlowState(gitDir(f), 42))!.skipped, [], "triage corrió y nada se salteó");
});

test("flow_fase4: con triage en auto false, No pausa; retomar con /omi-flow es el sí a esa pregunta y no vuelve a correr el triage", async (t) => {
	const f = await flowFixture(t, { flow: flow({ triage: { auto: false } }) });
	const d = drive(f);
	f.world.intake = replies(inferences(), { plan: true, reason: "toca varias capas" });
	f.session.answers.push("No");
	await d.command("#42");
	await d.reached("paused");
	assert.equal((await d.state())!.reason, "Pausado por la persona");
	assert.deepEqual((await d.state())!.triage, { plan: true, reason: "toca varias capas", published: true }, "el triage no es una pausa: ya corrió y quedó guardado");
	assert.match(f.selects[0]!.title, /^Triage: con plan · toca varias capas\n¿Sigo con plan\?/);
	await d.command("");
	await started(f);
	assert.equal(f.selects.length, 1, "retomar es el sí: no vuelve a preguntar");
	assert.equal(calls(f, "triage").length, 1);
	const state = (await d.state())!;
	assert.deepEqual(state.skipped.map((s) => s.step), [], "plan no está en este flujo");
	assert.match(f.world.issues.get(42)!.body, /### Triage\n\*\*Con plan\*\* · toca varias capas/);
});

test("flow_fase4: con «con plan», plan se saltea como hoy y queda anotado", async (t) => {
	const f = await flowFixture(t, { flow: { ...flow(), steps: [{ id: "disambiguation" }, { id: "triage", settings: { auto: true } }, { id: "plan", settings: { auto: true } }, ...flow().steps.slice(2)] } });
	f.world.intake = replies(inferences(), { plan: true, reason: "cambia un contrato que otros usan" });
	const d = drive(f);
	await d.command("#42");
	await started(f);
	const state = (await d.state())!;
	assert.deepEqual(state.skipped.map((s) => s.step), ["plan"]);
	assert.match(state.skipped[0]!.reason, /plan llega en la Fase 5 de OMI Flow \(el triage dijo con plan: cambia un contrato que otros usan\)/);
});

test("flow_fase4: un pedido sin nada bajo el umbral no pregunta nada y anota en la sección lo que decidió OMI", async (t) => {
	const f = await flowFixture(t, { flow: flow({ what: 90, how: 60 }) });
	f.world.intake = replies(inferences(
		{ kind: "what", text: "¿Sólo el README?", confidence: 90, options: [{ label: "Sólo el README" }, { label: "También los docs" }] },
		{ kind: "how", text: "¿Con la convención de commits del repo?", confidence: 100, options: [{ label: "Sí" }, { label: "No" }] },
	));
	const d = drive(f);
	await d.command(TYPO);
	await started(f);
	assert.equal(f.panels.filter((p) => p.component instanceof QuestionBatchPrompt).length, 0, "en el umbral o arriba: OMI decide");
	const body = f.world.issues.get(43)!.body;
	assert.match(body, /- \*\*Qué\*\* \(90 %\): ¿Sólo el README\? → OMI decidió: Sólo el README/);
	assert.match(body, /- \*\*Cómo\*\* \(100 %\): ¿Con la convención de commits del repo\? → OMI decidió: Sí/);
});

test("flow_fase4: una llamada sin resultado se reintenta; si sigue sin resultado, el flujo pausa con el motivo y no crea el issue", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	// Un intento con formato inválido y el siguiente vale: sigue sin pausar.
	f.world.intake = (call) => call.lens === "inferencias" && call.attempt === 1 ? "no es un JSON" : replies()(call);
	const d = drive(f);
	await d.command(TYPO);
	await started(f);
	assert.equal(calls(f, "inferencias").length, 2, "reintentó");
	assert.equal(created(f), 1);

	const g = await flowFixture(t, { flow: flow() });
	g.world.intake = (call) => call.lens === "inferencias" ? JSON.stringify({ inferences: [{ kind: "what" }] }) : replies()(call);
	const e = drive(g);
	await e.command(TYPO);
	await paused(g, "la pausa por las inferencias");
	assert.equal(calls(g, "inferencias").length, 3, "tres intentos");
	assert.match((await draft(g))!.reason!, /^La llamada de inferencias no dio resultado: formato inválido: la inferencia 1 no cumple el formato, tras 3 intentos/);
	assert.equal(created(g), 0, "sin resultado no se crea el issue"); assert.deepEqual([...g.world.issues.keys()], [42]);
	// Con la causa arreglada, /omi-flow sigue: la exploración ya estaba guardada.
	g.world.intake = replies();
	await e.command("");
	await started(g);
	assert.equal(calls(g, "exploración").length, 1); assert.equal(created(g), 1);
	// El triage también: sin resultado pausa, con el issue ya creado.
	const h = await flowFixture(t, { flow: flow() });
	h.world.intake = (call) => call.lens === "triage" ? Object.assign(new Error("el proveedor se cayó"), {}) : replies()(call);
	const x = drive(h);
	await x.command(TYPO);
	await until(async () => (await x.state(43))?.status === "paused", "la pausa por el triage");
	assert.match((await x.state(43))!.reason!, /^La llamada de triage no dio resultado: error del proveedor: el proveedor se cayó, tras 3 intentos/);
	assert.equal(created(h), 1);
});

test("flow_fase4: lo que se publica sale con los secretos tapados y sin nada activo", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = replies(inferences({ kind: "how", text: "¿Dejamos GH_TOKEN=ghp_abcdefghijklmnop1234 en el deploy? @alguien lo sabe, mirá https://example.com/x", confidence: 99, options: [{ label: "No, usar secrets" }, { label: "Sí" }] }), { plan: false, reason: "cuidado con @otro y su GH_TOKEN=ghp_zyxwvutsrqponmlk9876" });
	const d = drive(f);
	await d.command(TYPO);
	await started(f);
	const body = f.world.issues.get(43)!.body, section = body.slice(body.indexOf(SECTION_BEGIN));
	assert.doesNotMatch(body, /ghp_/); assert.match(section, /GH_TOKEN=\\\[tapado\\\]/);
	assert.match(section, /`@alguien`/); assert.doesNotMatch(section.replace(/`@alguien`/g, "").replace(/`@otro`/g, ""), /@alguien|@otro/, "una mención no queda activa");
	assert.match(section, /`https:\/\/example\.com\/x`/, "ni un link");
	assert.doesNotMatch(JSON.stringify(await d.state(43)), /ghp_/, "tampoco el estado guarda el secreto");
});

test("flow_fase4: sin pantalla (RPC o print) una pregunta de disambiguation pausa el flujo con la pregunta en el motivo", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	(f.ctx as unknown as { mode: string }).mode = "rpc";
	f.world.intake = replies(inferences({ kind: "what", text: "¿El botón va en el header?", confidence: 20 }));
	const d = drive(f);
	await d.command(TYPO);
	await paused(f, "la pausa sin pantalla");
	assert.match((await draft(f))!.reason!, /^disambiguation tiene una pregunta para vos y esta sesión no tiene pantalla para hacerla: «¿El botón va en el header\?» \(opciones: Lo recomendado · Lo otro\)/);
	assert.equal(created(f), 0); assert.equal(f.panels.filter((p) => p.component instanceof QuestionBatchPrompt).length, 0);
	// Con una pantalla, retomar la hace.
	(f.ctx as unknown as { mode: string }).mode = "tui";
	await d.command("");
	await answer(f, 1, "1");
	await started(f);
	assert.equal(created(f), 1);
});

test("flow_fase4: una edición del pedido por fuera de la sección entra en la primera ronda de pr como un comentario de quien editó", async (t) => {
	const f = await flowFixture(t, { flow: flow({ lenses: ["consistency"], pr: { auto_review: true, auto_fix: true, max_rounds: 1 }, triage: { auto: true } }), model: MODEL });
	f.world.permissions.set("maria", "write");
	f.world.lens = ({ lens }) => lens === "verificador" ? JSON.stringify({ comments: [{ id: "c1", class: "pide" }] }) : JSON.stringify({ findings: [] });
	// Después del triage, antes de abrir el PR: la persona agrega algo al pedido, arriba de la sección de OMI.
	f.world.onCreate = () => {
		const issue = f.world.issues.get(42)!;
		issue.body = issue.body.replace("El valor tiene que ser 2.", "El valor tiene que ser 2. Y que funcione en mobile.");
		f.world.editors.set(42, "maria");
	};
	const d = drive(f);
	await d.command("#42");
	await started(f);
	await implement(d);
	await d.reached("done");
	const state = (await d.state())!, round = state.rounds![0]!;
	assert.deepEqual(round.findings.map((x) => [x.source, x.comment?.kind, x.comment?.author]), [["persona", "edit", "maria"]]);
	assert.match(round.findings[0]!.text, /Editó el pedido del issue y ahora dice: Y que funcione en mobile\./);
	assert.ok(state.handled!.some((key) => key.startsWith("edit:")), "no vuelve a contar");
	// OMI lo responde en el issue, como a cualquier comentario suyo.
	const reply: GhComment | undefined = f.world.comments.find((c) => c.body.startsWith("<!-- omi-flow:reply:edit:"));
	assert.equal(reply?.kind, "issue"); assert.equal(reply?.number, 42);
	// Sin edición, o editado por alguien sin escritura, no cuenta.
	assert.equal(state.intake!.request, "El valor tiene que ser 2.", "el estado conserva el pedido que tomó disambiguation");
});

test("flow_fase4: una edición del pedido de alguien sin permiso de escritura no cuenta, y sin edición no hay nada que contar", async (t) => {
	const f = await flowFixture(t, { flow: flow({ lenses: ["consistency"], pr: { auto_review: true, auto_fix: true, max_rounds: 1 } }), model: MODEL });
	f.world.lens = () => JSON.stringify({ findings: [] });
	f.world.onCreate = () => { f.world.issues.get(42)!.body += "\nagregado por un curioso"; f.world.editors.set(42, "curioso"); };
	const d = drive(f);
	await d.command("#42");
	await started(f);
	await implement(d);
	await d.reached("done");
	assert.deepEqual((await d.state())!.rounds![0]!.findings, []);
	const g = await flowFixture(t, { flow: flow({ lenses: ["consistency"], pr: { auto_review: true, auto_fix: true, max_rounds: 1 } }), model: MODEL });
	g.world.lens = () => JSON.stringify({ findings: [] });
	const e = drive(g);
	await e.command("#42");
	await started(g);
	await implement(e);
	await e.reached("done");
	assert.deepEqual((await e.state())!.rounds![0]!.findings, []);
	assert.ok(!g.world.calls.some((args) => args.some((arg) => arg.includes("editor{login}"))), "sin diferencias no pregunta quién editó");
});

test("flow_fase4: /omi-flow stop con un pedido sin issue lo descarta: no queda nada creado", async (t) => {
	const f = await flowFixture(t, { flow: flow() });
	f.world.intake = replies(inferences({ kind: "what", text: "¿Dónde va?", confidence: 10 }));
	const d = drive(f);
	await d.command(TYPO);
	await answer(f, 1);
	await d.command("stop");
	assert.match(f.notes.at(-1)!.message, /El pedido todavía no tenía issue: lo descarté y no creé nada\./);
	assert.equal(await draft(f), undefined); assert.equal(created(f), 0);
	// Sin flujo y sin chat de la persona, /omi-flow no tiene qué tomar.
	await d.command("");
	assert.match(errors(f).at(-1)!, /no tiene un flujo pausado ni una conversación/);
});

test("issue-section: el pedido queda byte a byte, un marcador dentro de un bloque de código no cuenta y la sección se reescribe entera", () => {
	const request = "Arreglá el login\n\n```md\n<!-- omi-flow:section -->\nesto es código\n<!-- /omi-flow:section -->\n```\n\ny listo";
	const state = { intake: { source: "text" as const, request, comments: [], inferences: [{ id: "i1", kind: "how" as const, text: "¿zod?", confidence: 70, options: [{ label: "sí", description: "" }], resolution: { by: "omi" as const, choice: "sí" } }] } };
	const body = withSection(request, sectionBlock(state));
	assert.ok(body.startsWith(`${request}\n\n${SECTION_BEGIN}\n`), "el pedido de arriba no se toca");
	assert.equal(splitIssueBody(body).request, request); assert.ok(splitIssueBody(body).section!.startsWith(SECTION_BEGIN));
	// Reescribir cambia sólo la sección: lo de afuera sigue igual, también lo que se agregó después.
	const edited = body.replace("y listo", "y listo, también en mobile");
	const next = withSection(edited, sectionBlock({ ...state, intake: { ...state.intake, inferences: [] } }));
	assert.equal(next.split("\n## OMI Flow\n").length, 2, "una sola sección");
	assert.ok(next.startsWith(edited.slice(0, edited.indexOf("\n\n<!-- omi-flow:section -->\n## OMI Flow"))));
	assert.ok(!sameRequest(splitIssueBody(next).request, request)); assert.equal(splitIssueBody(next).request, "Arreglá el login\n\n```md\n<!-- omi-flow:section -->\nesto es código\n<!-- /omi-flow:section -->\n```\n\ny listo, también en mobile");
	// Un cuerpo con el espacio del final distinto es el mismo pedido; uno sin sección es todo pedido.
	assert.ok(sameRequest("hola\n", "hola")); assert.deepEqual(splitIssueBody("sólo el pedido\n"), { request: "sólo el pedido\n", section: undefined });
	assert.equal(withSection("", sectionBlock({})).startsWith(SECTION_BEGIN), true);
	// Un bloque de código que queda abierto al final no se come la sección.
	const open = withSection("texto\n```js\nsin cerrar", sectionBlock({}));
	assert.ok(splitIssueBody(open).section, open); assert.equal(withSection(open, sectionBlock({})).split(SECTION_BEGIN).length, 2);
	assert.equal(sectionBlock({}).startsWith(SECTION_BEGIN) && sectionBlock({}).endsWith(SECTION_END), true);
});

test("disambiguation: qué va a pregunta según el umbral de su tipo, y cómo se lee una inferencia", () => {
	const confidence = { what: 90, how: 60 };
	assert.deepEqual([needsAnswer({ kind: "what", confidence: 75 }, confidence), needsAnswer({ kind: "how", confidence: 75 }, confidence)], [true, false]);
	assert.deepEqual([needsAnswer({ kind: "what", confidence: 90 }, confidence), needsAnswer({ kind: "what", confidence: 89 }, confidence), needsAnswer({ kind: "how", confidence: 60 }, confidence), needsAnswer({ kind: "how", confidence: 59 }, confidence)], [false, true, false, true], "en el umbral OMI decide; debajo, pregunta");
	const reply = parseInferences(JSON.stringify({ inferences: [
		{ kind: "what", text: "  ¿El botón\nva en el header?  ", confidence: 74.6, options: ["En el header", { label: "En el header", description: "repetida" }, { label: "En el footer", description: "Abajo" }] },
		{ kind: "how", text: "¿zod? GH_TOKEN=ghp_abcdefghijklmnop1234", confidence: 100, options: [{ label: "typebox" }] },
	] }));
	assert.ok(reply.ok);
	if (!reply.ok) return;
	assert.deepEqual(reply.inferences[0], { id: "i1", kind: "what", text: "¿El botón va en el header?", confidence: 75, options: [{ label: "En el header", description: "" }, { label: "En el footer", description: "Abajo" }] }, "una línea, opciones sin repetir y la recomendada primero");
	assert.doesNotMatch(reply.inferences[1]!.text, /ghp_/);
	const decided = decide(reply.inferences, confidence);
	assert.deepEqual(decided.map((i) => i.resolution), [undefined, { by: "omi", choice: "typebox" }]); assert.equal(recommended(reply.inferences[0]!), "En el header");
	for (const bad of ["no es JSON", "{}", JSON.stringify({ inferences: [{ kind: "which", text: "x", confidence: 50, options: ["a"] }] }), JSON.stringify({ inferences: [{ kind: "what", text: "x", confidence: 150, options: ["a"] }] }), JSON.stringify({ inferences: [{ kind: "what", text: "x", confidence: 50, options: [] }] })]) assert.equal(parseInferences(bad).ok, false, bad);
	assert.deepEqual(parseInferences(JSON.stringify({ inferences: [] })), { ok: true, inferences: [] }, "un pedido claro no deja nada por suponer");
	assert.equal(parseInferences(JSON.stringify({ inferences: Array.from({ length: 13 }, () => ({ kind: "what", text: "x", confidence: 50, options: ["a"] })) })).ok, false);
});

test("triage: se lee «con plan» o «sin plan» con su motivo; sin motivo o sin decisión no vale", () => {
	assert.deepEqual(parseTriage('{"plan":false,"reason":"es un cambio de una línea"}'), { ok: true, plan: false, reason: "es un cambio de una línea" });
	assert.deepEqual(parseTriage('```json\n{"plan":"con plan","reason":"toca varias capas"}\n```'), { ok: true, plan: true, reason: "toca varias capas" });
	for (const bad of ["sin plan", '{"plan":"quizás","reason":"x"}', '{"plan":true}', '{"plan":true,"reason":"  "}']) assert.equal(parseTriage(bad).ok, false, bad);
});
