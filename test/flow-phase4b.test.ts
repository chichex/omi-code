import assert from "node:assert/strict";
import { test } from "node:test";
import { artifactFindings, checkArtifact, correlationOf, REASON_TEXT, runTitle, workflowLenses, WORKFLOW_FIND_MS, WORKFLOW_LIMIT_MS, type Expected } from "../src/flow/workflow-lens.ts";
import { REVIEW_REASONS } from "../scripts/review/contract.ts";
import { lensTally } from "../src/flow/review-comment.ts";
import { parseFlowConfig } from "../src/flow/config.ts";
import { MODEL, claudeReview, drive, flowFile, flowFixture, load, until, type Fixture, type ReviewFinding, type ReviewReply } from "./helpers/flow.ts";

// #174, Fase 4b de #133: Claude Review (.github/workflows/claude-review.yml) es un lente de workflow de `pr`. En cada ronda OMI lo dispara junto con los lentes de OMI,
// encuentra su run por el `run-name`, lo espera, baja su artefacto omi-review-v1, lo valida y suma sus hallazgos a la ronda antes del verificador. Git real con un origin
// bare, `gh` falso con workflows, runs y artefactos (test/helpers/flow.ts), y el modelo de cada lente falso.
type Driver = ReturnType<typeof drive>;
const WORKFLOW = ".github/workflows/claude-review.yml";
const NONE = JSON.stringify({ findings: [] });
/** El verificador deja todo como lo dieron los lentes. */
const KEPT = JSON.stringify({ findings: [], discarded: [] });
/** Los lentes de OMI no ven nada y el verificador no cambia nada. */
const quiet = ({ lens }: { lens: string }) => lens === "verificador" ? KEPT : NONE;
const FINDING: ReviewFinding = { severity: "high", message: "Falta validar el input", path: "value.txt", line: 1 };
const CLAUDE = { id: "claude_review", path: WORKFLOW };

/** El flow.json con `consistency` y Claude Review en pr: sin preguntas por defecto, hasta 2 rondas y sin merge. */
function withReview(pr: Record<string, unknown> = {}, lenses: unknown[] = [{ id: "consistency" }, CLAUDE]) {
	const file = flowFile({}, { auto: true, auto_review: true, auto_fix: true, max_rounds: 2, ...pr }) as { steps: { id: string; lenses?: unknown[] }[] };
	file.steps.find((step) => step.id === "pr")!.lenses = lenses;
	return file;
}
/** Del arranque al PR draft: el Implementador deja value en 2 y cierra; desde ahí corren las rondas. */
async function implement(f: Fixture, d: Driver): Promise<void> {
	await d.command("#42");
	await until(() => f.sent.length === 1, "el arranque del Implementador");
	await d.call("write", { path: "value.txt", content: "2\n" });
	await d.call("omi_flow_done", { message: "fix: value vale 2", summary: "Cambia value.txt a 2." });
	await d.settle();
}
/** La corrección número `turn`: el Implementador deja un archivo y cierra diciendo qué hizo con cada hallazgo. */
async function correct(f: Fixture, d: Driver, turn: number, handled: Record<string, unknown>[]) {
	await until(() => f.sent.length === turn, `el arranque de la corrección ${turn - 1}`);
	await d.call("write", { path: "validate.txt", content: `corrección ${turn}\n` });
	await d.call("omi_flow_done", { message: "fix: valida el input", summary: "Valida el input.", handled });
	await d.settle();
}
const rounds = (f: Fixture) => f.world.comments.filter((c) => c.body.startsWith("<!-- omi-flow:round:"));
const calls = (f: Fixture, what: string) => f.world.calls.filter((args) => args[0] === "run" && args[1] === what);

test("flow_fase4b: Claude Review corre en cada ronda de pr: con 0 hallazgos de los lentes de OMI y 1 suyo la ronda abre, el verificador lo ve, figura como claude_review y el Implementador lo corrige", async (t) => {
	const f = await flowFixture(t, { flow: withReview(), model: MODEL });
	f.world.lens = quiet;
	claudeReview(f, (_dispatch, count) => ({ findings: count === 1 ? [FINDING] : [] }));
	const d = drive(f);
	await implement(f, d);
	await until(() => f.sent.length === 2, "la corrección");
	const kickoff = f.sent[1]!.content;
	assert.match(kickoff, /corrección de la ronda 1/); assert.match(kickoff, /"text": "Falta validar el input"/); assert.match(kickoff, /"from": "lente claude_review"/);
	await correct(f, d, 2, [{ id: "h1", fixed: true, note: "Validé el input en validate.txt" }]);
	await d.reached("done");
	const state = (await d.state())!, [first, second] = f.world.dispatches;
	// Un disparo por ronda, en la rama default, con el PR, el HEAD revisado y una correlación única por flujo, ronda y lente.
	assert.equal(f.world.dispatches.length, 2);
	// `gh workflow run` recibe el nombre del archivo, no la ruta (el selector de `gh` no la acepta).
	assert.equal(first!.workflow, "claude-review.yml"); assert.equal(first!.ref, "main"); assert.equal(first!.repo, "test/repo");
	assert.deepEqual(Object.keys(first!.inputs).sort(), ["correlation_id", "pr", "sha"]);
	assert.equal(first!.inputs.pr, "100"); assert.equal(first!.inputs.sha, state.rounds![0]!.commit); assert.match(first!.inputs.correlation_id!, /^omi-flow-42-r1-claude_review-[0-9a-f]{8}$/);
	assert.equal(second!.inputs.sha, state.rounds![1]!.commit, "la ronda 2 revisa el HEAD nuevo"); assert.notEqual(second!.inputs.sha, first!.inputs.sha);
	assert.match(second!.inputs.correlation_id!, /^omi-flow-42-r2-claude_review-[0-9a-f]{8}$/); assert.notEqual(second!.inputs.correlation_id, first!.inputs.correlation_id);
	// Encuentra el run en la lista de los workflow_dispatch de ese workflow, lo lee y baja su artefacto.
	assert.ok(calls(f, "list").every((args) => args.includes("claude-review.yml") && args.includes("workflow_dispatch")));
	assert.equal(calls(f, "download").length, 2);
	// El hallazgo entra en la ronda con el lente claude_review y abre la ronda aunque los lentes de OMI no hayan dado nada.
	assert.deepEqual(state.rounds![0]!.findings.map((item) => [item.source, item.severity, item.text, item.path, item.line]), [["claude_review", "high", "Falta validar el input", "value.txt", 1]]);
	assert.deepEqual(state.rounds![0]!.missing, []); assert.equal(state.rounds![0]!.notes, undefined); assert.deepEqual(state.rounds![0]!.reviewed, ["consistency", "claude_review"]);
	// El comentario cuenta lo que dejó cada lente que dio resultado, también con cero: así se sabe que corrió.
	assert.match(rounds(f)[0]!.body, /\*\*Hallazgos por lente\*\*[^\n]*: `consistency`: 0 hallazgos · `claude_review`: 1 hallazgo\./);
	assert.match(rounds(f)[1]!.body, /\*\*Hallazgos por lente\*\*[^\n]*: `consistency`: 0 hallazgos · `claude_review`: 0 hallazgos\./);
	assert.match(rounds(f)[0]!.body, /\*\*1 hallazgo abre ronda\*\*[\s\S]*- \*\*high\*\* · `claude_review` · `value\.txt:1` — Falta validar el input/);
	assert.match(rounds(f)[1]!.body, /No hay hallazgos que abran ronda/); assert.doesNotMatch(rounds(f)[0]!.body, /Lentes sin resultado|Notas de los lentes/);
	assert.match(f.world.pulls[0]!.body, /`claude_review`/);
	// Sin fila de perfil ni llamada al modelo: el lente de workflow no usa el de OMI. El verificador sí ve su hallazgo, como el de cualquier lente.
	assert.deepEqual(f.world.lensCalls.map((call) => call.lens), ["consistency", "verificador", "consistency"]);
	assert.match(f.world.lensCalls[1]!.user, /## Hallazgos de los lentes \(1\)[\s\S]*"lens": "claude_review"[\s\S]*Falta validar el input/);
	assert.ok(!f.notes.some((note) => note.type === "error"), f.notes.map((note) => note.message).join("\n"));
});

const NO_RESULT: [string, ReviewReply | undefined, RegExp][] = [
	["no aparece el run", undefined, /^el run no apareció en 2 min$/],
	["aparecen dos runs con la correlación", { copies: 2 }, /^aparecieron 2 runs con la correlación del disparo/],
	["aparece un segundo run después del primero", { lateCopy: true }, /^aparecieron 2 runs con la correlación del disparo/],
	["el run falla", { findings: [FINDING], run: { conclusion: "failure" } }, /^el run terminó en failure$/],
	// El workflow termina en failure con cualquier `state` que no sea complete y sube el artefacto igual (`if: always()`): el motivo dice el state.
	["el run falla con un review incompleto", { run: { conclusion: "failure" }, artifact: { state: "incomplete", verdict: "unknown" } }, /^el run terminó en failure: el review no terminó \(state: incomplete\)$/],
	["el run falla con un review en error", { run: { conclusion: "failure" }, artifact: { state: "error", verdict: "unknown" } }, /^el run terminó en failure: el review no terminó \(state: error\)$/],
	// #179: el artefacto dice por qué el reviewer no terminó (un código de la lista y números) y OMI lo muestra con un texto fijo. Con `max_turns` el tope manda aunque el SDK haya contado un turno de más.
	["el run falla porque el reviewer agotó los turnos", { run: { conclusion: "failure" }, artifact: { state: "error", verdict: "unknown", reason: "max_turns", turns: 81, maxTurns: 80, durationSeconds: 612 } }, /^el run terminó en failure: el reviewer agotó los turnos \(80 de 80\)$/],
	["el run falla por un error del SDK sin conteo", { run: { conclusion: "failure" }, artifact: { state: "error", verdict: "unknown", reason: "sdk_error" } }, /^el run terminó en failure: el reviewer falló por un error del SDK o del runner$/],
	["el run falla con un review que terminó pero dijo unknown", { run: { conclusion: "failure" }, artifact: { state: "incomplete", verdict: "unknown", reason: "unknown_verdict", turns: 41, maxTurns: 80 } }, /^el run terminó en failure: el reviewer terminó sin dar un veredicto: dijo unknown \(41 de 80\)$/],
	["el run falla con un motivo de un artefacto de otro HEAD", { run: { conclusion: "failure" }, artifact: { state: "error", reason: "max_turns", maxTurns: 80, headSha: "d".repeat(40) } }, /^el run terminó en failure: el artefacto revisó otro commit/],
	["el run falla con un motivo que no es de la lista", { run: { conclusion: "failure" }, artifact: { state: "error", reason: "ghp_abcdefghijklmnop1234 texto libre" } }, /^el run terminó en failure: el artefacto no cumple el formato de omi-review-v1$/],
	["el run falla con un conteo inválido", { run: { conclusion: "failure" }, artifact: { state: "error", reason: "max_turns", turns: -1 } }, /^el run terminó en failure: el artefacto no cumple el formato de omi-review-v1$/],
	["el run falla y su artefacto es de otro HEAD", { run: { conclusion: "failure" }, artifact: { state: "incomplete", headSha: "d".repeat(40) } }, /^el run terminó en failure: el artefacto revisó otro commit/],
	["el run falla sin dejar artefacto", { run: { conclusion: "failure" }, noArtifact: true }, /^el run terminó en failure$/],
	["el run falla y deja un artefacto que no es un JSON", { run: { conclusion: "failure" }, raw: "no es un json" }, /^el run terminó en failure$/],
	["el run se cancela", { run: { conclusion: "cancelled" } }, /^el run terminó en cancelled$/],
	["vence el plazo", { findings: [FINDING], run: { status: "in_progress" } }, /^el run no terminó en 25 min$/],
	["el artefacto es de otro HEAD", { findings: [FINDING], artifact: { headSha: "d".repeat(40) } }, /^el artefacto revisó otro commit \(ddddddd, no [0-9a-f]{7}\)$/],
	["el artefacto es de otra correlación", { findings: [FINDING], artifact: { correlationId: "omi-flow-42-r1-claude_review-ffffffff" } }, /^el artefacto es de otra correlación$/],
	["el artefacto es de otro PR", { findings: [FINDING], artifact: { pr: 7 } }, /^el artefacto es del PR #7, no del #100$/],
	["state no es complete", { findings: [FINDING], artifact: { state: "incomplete" } }, /^el review no terminó \(state: incomplete\)$/],
	["el contrato es otro", { findings: [FINDING], artifact: { contract: "omi-review-v2" } }, /^el artefacto no es de omi-review-v1$/],
	["el artefacto no cumple el formato", { artifact: { findings: [{ id: "F1" }] } }, /^el artefacto no cumple el formato de omi-review-v1$/],
	["el artefacto no es un JSON", { raw: "no es un json" }, /^el artefacto no es un JSON$/],
	["el run no deja artefacto", { noArtifact: true }, /no artifact matches the name/],
];
for (const [name, reply, reason] of NO_RESULT) {
	test(`flow_fase4b: sin resultado (${name}), Claude Review no frena la ronda: queda anotado con el motivo y la ronda sigue con los demás lentes`, async (t) => {
		const f = await flowFixture(t, { flow: withReview({}, [{ id: "consistency" }, CLAUDE]), model: MODEL });
		f.world.lens = quiet;
		claudeReview(f, () => reply);
		const d = drive(f);
		await implement(f, d);
		await d.reached("done");
		const state = (await d.state())!, round = state.rounds![0]!;
		assert.equal(state.rounds!.length, 1); assert.equal(f.sent.length, 1, "no hay corrección"); assert.deepEqual(round.findings, [], "nada de lo que dijo se toma");
		assert.deepEqual(round.missing.map((miss) => miss.lens), ["claude_review"]); assert.match(round.missing[0]!.reason, reason);
		assert.deepEqual(round.reviewed, ["consistency"], "un lente sin resultado no cuenta como que corrió"); assert.match(rounds(f)[0]!.body, /\*\*Hallazgos por lente\*\*[^\n]*: `consistency`: 0 hallazgos\.\n/);
		assert.match(rounds(f)[0]!.body, /\*\*Lentes sin resultado\*\* \(no frenan la revisión\):\n- `claude_review`: /);
		assert.match(f.world.pulls[0]!.body, /Lentes sin resultado: `claude_review`/);
		assert.equal(calls(f, "cancel").length, 0, "no cancela el run");
		assert.ok(!f.notes.some((note) => note.type === "error"), f.notes.map((note) => note.message).join("\n"));
	});
}

// Una operación de GitHub que no responde (el proceso `gh` colgado, sin mirar la señal) no deja la ronda esperando: el plazo la corta y el lente queda sin resultado.
const HUNG: [string, (args: string[]) => boolean, RegExp][] = [
	["el disparo", (args) => args[0] === "workflow" && args[1] === "run", /^GitHub no respondió al disparar el workflow/],
	["la lista de runs", (args) => args[0] === "run" && args[1] === "list", /^el run no apareció en/],
	["la lectura del run", (args) => args[0] === "run" && args[1] === "view", /^el run no terminó en/],
	["la descarga del artefacto", (args) => args[0] === "run" && args[1] === "download", /^GitHub no entregó el artefacto dentro del plazo/],
];
for (const [name, hangs, reason] of HUNG) {
	test(`flow_fase4b: si ${name} no responde, vence el plazo y la ronda sigue sin Claude Review`, async (t) => {
		// Con el reloj falso los 25 minutos no pasarían nunca: los plazos reales son cortos y el reloj sigue siendo el de los tests.
		const f = await flowFixture(t, { flow: withReview(), model: MODEL, ci: { workflowMs: 150, workflowFindMs: 150 } });
		f.world.lens = quiet;
		claudeReview(f, { findings: [FINDING] });
		f.world.onCall = (args) => hangs(args) ? new Promise<void>(() => {}) : undefined;
		const d = drive(f);
		await implement(f, d);
		await d.reached("done", 15000);
		const round = (await d.state())!.rounds![0]!;
		assert.deepEqual(round.missing.map((miss) => miss.lens), ["claude_review"]); assert.match(round.missing[0]!.reason, reason);
		assert.deepEqual(round.findings, []); assert.deepEqual(round.reviewed, ["consistency"]);
	});
}
test("flow_fase4b: una lectura que vuelve después del plazo no se acepta, ni siquiera con el run terminado", async (t) => {
	const f = await flowFixture(t, { flow: withReview(), model: MODEL });
	f.world.lens = quiet;
	claudeReview(f, { findings: [FINDING] });
	// Para cuando `gh run view` contesta (con el run terminado), el reloj ya pasó los 25 minutos.
	f.world.onCall = async (args) => { if (args[0] === "run" && args[1] === "view") await f.ci.sleep(26 * 60_000, new AbortController().signal); };
	const d = drive(f);
	await implement(f, d);
	await d.reached("done");
	const round = (await d.state())!.rounds![0]!;
	assert.deepEqual(round.missing.map((miss) => [miss.lens, miss.reason]), [["claude_review", "el run no terminó en 25 min"]]);
	assert.deepEqual(round.findings, []); assert.equal(calls(f, "download").length, 0);
});

test("flow_fase4b: el plazo es de 25 minutos desde el disparo y la ventana para que aparezca el run es de 2; un run que tarda en aparecer y en terminar igual da resultado", async (t) => {
	assert.equal(WORKFLOW_LIMIT_MS, 25 * 60_000); assert.equal(WORKFLOW_FIND_MS, 2 * 60_000);
	const f = await flowFixture(t, { flow: withReview({}, [CLAUDE]), model: MODEL });
	f.world.lens = quiet;
	// Aparece después de unas listas y termina después de unas lecturas.
	claudeReview(f, { findings: [{ severity: "low", message: "Renombrar la variable" }], run: { hidden: 3, status: "in_progress", waits: 5 } });
	const d = drive(f);
	await implement(f, d);
	await d.reached("done");
	const round = (await d.state())!.rounds![0]!;
	assert.deepEqual(round.missing, []); assert.deepEqual(round.findings.map((item) => [item.source, item.severity, item.text]), [["claude_review", "low", "Renombrar la variable"]]);
	assert.ok(calls(f, "list").length >= 4 && calls(f, "view").length >= 6, "esperó con lecturas, no con un solo vistazo");
	// Un run que no termina nunca se deja de esperar al cabo del plazo, sin cancelarlo, y un artefacto que deje después se ignora.
	const slow = await flowFixture(t, { flow: withReview({}, [{ id: "consistency" }, CLAUDE]), model: MODEL });
	slow.world.lens = quiet;
	claudeReview(slow, { run: { status: "in_progress" } });
	const e = drive(slow);
	await implement(slow, e);
	await e.reached("done");
	assert.ok(calls(slow, "view").length >= 25 * 3 - 5, "mira cada 20 s durante 25 min");
	assert.equal(calls(slow, "download").length, 0); assert.equal(calls(slow, "cancel").length, 0);
});

test("flow_fase4b: alcanza con que un lente dé resultado: con los de OMI caídos, Claude Review sigue la ronda; si ninguno da, pausa y /omi-flow la reintenta", async (t) => {
	const f = await flowFixture(t, { flow: withReview(), model: MODEL });
	f.world.lens = ({ lens }) => lens === "verificador" ? KEPT : new Error("503 overloaded");
	claudeReview(f, (_dispatch, count) => ({ findings: count === 1 ? [FINDING] : [] }));
	const d = drive(f);
	await implement(f, d);
	await until(() => f.sent.length === 2, "la corrección: Claude Review dio resultado y abrió la ronda");
	const round = (await d.state())!.rounds![0]!;
	assert.deepEqual(round.findings.map((item) => item.source), ["claude_review"]); assert.deepEqual(round.missing.map((miss) => miss.lens), ["consistency"]); assert.deepEqual(round.reviewed, ["claude_review"]);
	// Ningún lente da resultado: no hubo revisión y el flujo pausa, sin publicar la ronda.
	const blind = await flowFixture(t, { flow: withReview({}, [{ id: "consistency" }, CLAUDE]), model: MODEL });
	blind.world.lens = () => new Error("503 overloaded");
	claudeReview(blind, { run: { conclusion: "failure" } });
	const e = drive(blind);
	await implement(blind, e);
	await e.reached("paused");
	const state = (await e.state())!;
	assert.match(state.reason!, /^Ningún lente pudo revisar el PR #100 en la ronda 1: .*503 overloaded.*; claude_review: el run terminó en failure\. Sin revisión no sigue a merge; \/omi-flow la reintenta\.$/);
	assert.equal(state.rounds![0]!.stage, "review"); assert.equal(rounds(blind).length, 0);
	blind.world.lens = quiet; claudeReview(blind, {});
	await e.command("#42");
	await e.reached("done");
	assert.equal(blind.world.dispatches.length, 2, "la reintento dispara de nuevo");
	assert.notEqual(blind.world.dispatches[0]!.inputs.correlation_id, blind.world.dispatches[1]!.inputs.correlation_id);
});

test("flow_fase4b: un pr sólo con Claude Review abre rondas igual: sin lentes de OMI no hay modelo que llamar y el verificador ve su hallazgo", async (t) => {
	const f = await flowFixture(t, { flow: withReview({}, [CLAUDE]), model: MODEL });
	f.world.lens = quiet;
	claudeReview(f, (_dispatch, count) => ({ findings: count === 1 ? [FINDING] : [] }));
	const d = drive(f);
	await implement(f, d);
	await until(() => f.sent.length === 2, "la corrección");
	await correct(f, d, 2, [{ id: "h1", fixed: true, note: "Validé" }]);
	await d.reached("done");
	const state = (await d.state())!;
	assert.deepEqual(state.rounds!.map((round) => [round.number, round.stage, round.findings.length]), [[1, "done", 1], [2, "done", 0]]);
	assert.deepEqual(f.world.lensCalls.map((call) => call.lens), ["verificador"], "el único modelo que corre es el del verificador");
	assert.equal(f.world.dispatches.length, 2);
});

test("flow_fase4b: si el workflow que corrió no es el de la base fijada del flujo, la ronda lo dice y el resultado vale", async (t) => {
	const f = await flowFixture(t, { flow: withReview({ max_rounds: 1 }), model: MODEL });
	f.world.lens = quiet;
	claudeReview(f, { findings: [FINDING], artifact: { workflowSha: "9".repeat(40) } });
	const d = drive(f);
	await implement(f, d);
	await d.reached("done");
	const state = (await d.state())!, round = state.rounds![0]!;
	assert.deepEqual(round.findings.map((item) => item.source), ["claude_review"], "el resultado vale");
	assert.deepEqual(round.notes, [{ lens: "claude_review", text: `corrió con el workflow de 9999999, no con el de la base fijada del flujo (${state.base.commit.slice(0, 7)})` }]);
	assert.match(rounds(f)[0]!.body, /\*\*Notas de los lentes de workflow\*\* \(el resultado vale\):\n- `claude_review`: corrió con el workflow de 9999999, no con el de la base fijada del flujo \([0-9a-f]{7}\)/);
	assert.deepEqual(round.missing, []);
});

test("flow_fase4b: cerrar OMI mientras espera al workflow y volver: la ronda se corre entera de nuevo, con otra correlación; el run viejo se ignora", async (t) => {
	const f = await flowFixture(t, { flow: withReview(), model: MODEL });
	f.world.lens = quiet;
	claudeReview(f, { findings: [FINDING] });
	// El reloj de los tests es falso (25 minutos pasan en un instante): para cortar a mitad de la espera, la lectura del run se cuelga, sin mirar la señal.
	f.world.onCall = (args) => args[0] === "run" && args[1] === "view" ? new Promise<void>(() => {}) : undefined;
	const first = drive(f);
	await implement(f, first);
	await until(() => f.world.calls.some((args) => args[0] === "run" && args[1] === "view"), "la espera del run");
	assert.equal(f.world.dispatches.length, 1);
	await first.emit("session_shutdown", {});
	await until(async () => (await first.state())?.status === "paused", "la pausa al cerrar");
	assert.equal((await first.state())!.rounds![0]!.stage, "review");
	delete f.world.onCall;
	claudeReview(f, { findings: [] });
	const reopened = await load(f), second = drive(f, reopened);
	await second.emit("session_start", { reason: "resume" });
	await second.command("#42");
	await second.reached("done");
	const state = (await second.state())!, [one, two] = f.world.dispatches;
	assert.equal(f.world.dispatches.length, 2);
	assert.match(one!.inputs.correlation_id!, /-r1-claude_review-/); assert.match(two!.inputs.correlation_id!, /-r1-claude_review-/); assert.notEqual(one!.inputs.correlation_id, two!.inputs.correlation_id);
	assert.equal(one!.inputs.sha, two!.inputs.sha);
	assert.deepEqual(state.rounds!.map((round) => [round.number, round.findings.length, round.missing.length]), [[1, 0, 0]], "lo del run viejo no entra");
});

test("flow_fase4b: «¿Reviso el PR?» nombra los lentes de workflow junto a los de OMI; un No no dispara nada", async (t) => {
	const f = await flowFixture(t, { flow: withReview({ auto_review: false }), model: MODEL });
	f.session.answers.push("No");
	f.world.lens = () => new Error("no tendría que revisar");
	claudeReview(f, { findings: [FINDING] });
	const d = drive(f);
	await implement(f, d);
	await d.reached("done");
	assert.match(f.selects.at(-1)!.title, /^Revisión · issue #42 · ronda 1 de 2\nPR #100 · [0-9a-f]{7}\nLentes: consistency, claude_review\n¿Reviso el PR\?\nEsc pausa$/);
	assert.equal(f.world.dispatches.length, 0); assert.equal(f.world.lensCalls.length, 0);
});

test("flow_fase4b: lo que dice el artefacto es dato: se valida, los secretos se tapan y una ruta que no es del repo queda sin ubicación", () => {
	const sha = (char: string) => char.repeat(40);
	const expected: Expected = { repo: "test/repo", pr: 100, sha: sha("b"), correlation: "omi-flow-42-r1-claude_review-0123abcd", runId: 9001, attempt: 1 };
	const artifact = (over: Record<string, unknown> = {}) => ({ version: 1, contract: "omi-review-v1", repo: "Test/Repo", pr: 100, headSha: sha("b"), baseSha: sha("a"), diffBaseSha: sha("a"), workflowSha: sha("a"), materialHash: "f".repeat(64), materialComplete: true, fileCount: 1,
		correlationId: expected.correlation, runId: 9001, runAttempt: 1, state: "complete", verdict: "findings", findings: [{ id: "F1", severity: "high", message: "x", path: "a.ts", line: 3 }], ...over });
	assert.equal(checkArtifact(artifact(), expected).ok, true, "el repo se compara sin mayúsculas");
	const bad: [Record<string, unknown>, RegExp][] = [
		[{ contract: "otro" }, /no es de omi-review-v1/], [{ pr: 7 }, /es del PR #7, no del #100/], [{ headSha: sha("c") }, /otro commit \(ccccccc, no bbbbbbb\)/], [{ correlationId: "omi-flow-42-r2-claude_review-0123abcd" }, /otra correlación/],
		[{ repo: "otro/repo" }, /otro repo/], [{ runId: 9002 }, /otro run/], [{ runAttempt: 2 }, /otro run/], [{ state: "error" }, /state: error/], [{ state: "incomplete" }, /state: incomplete/], [{ headSha: "abc" }, /no cumple el formato/],
		[{ findings: [{ id: "F1", severity: "grave", message: "x", path: null, line: null }] }, /no cumple el formato/], [{ findings: [{ id: "F1", severity: "low", message: "   ", path: null, line: null }] }, /no cumple el formato/],
	];
	for (const [over, reason] of bad) { const checked = checkArtifact(artifact(over), expected); assert.ok(!checked.ok && reason.test(checked.reason), JSON.stringify(over)); }
	for (const raw of [null, "texto", [], 42]) assert.equal(checkArtifact(raw, expected).ok, false);
	const found = artifactFindings({ findings: [
		{ id: "F1", severity: "critical", message: "El token GH_TOKEN=ghp_abcdefghijklmnop1234 quedó en el código", path: "src/a.ts", line: 12 },
		{ id: "F2", severity: "low", message: "Ruta de afuera", path: "/etc/passwd", line: 3 }, { id: "F3", severity: "medium", message: "Sin línea", path: "src/b.ts", line: null },
		{ id: "F4", severity: "unknown", message: "Sin ubicación", path: null, line: 9 }, { id: "F5", severity: "high", message: "Con \u001b[2J control", path: "../x.ts", line: 1 },
		// Una ruta con forma de secreto (lo que el reviewer escribió en `path`) no se guarda ni se publica: `safePath` sólo mira su forma.
		{ id: "F6", severity: "high", message: "Ruta con un token", path: "config/GH_TOKEN=ghp_abcdefghijklmnop1234.env", line: 4 },
	] }, "claude_review");
	assert.deepEqual(found, [
		{ source: "claude_review", severity: "critical", text: "El token GH_TOKEN=[tapado] quedó en el código", path: "src/a.ts", line: 12 },
		{ source: "claude_review", severity: "low", text: "Ruta de afuera" }, { source: "claude_review", severity: "medium", text: "Sin línea", path: "src/b.ts" },
		{ source: "claude_review", severity: "unknown", text: "Sin ubicación" }, { source: "claude_review", severity: "high", text: "Con [2J control" },
		{ source: "claude_review", severity: "high", text: "Ruta con un token" },
	]);
	// El comentario de la ronda cuenta lo que vio cada lente que dio resultado (también con cero); uno que vieron varios cuenta en cada uno y los comentarios de personas no son de ningún lente.
	const finding = (id: string, source: string, lenses?: string[]) => ({ id, source, severity: "medium" as const, text: "x", ...(lenses ? { lenses } : {}) });
	assert.equal(lensTally({ reviewed: ["consistency", "security", "claude_review"], findings: [finding("h1", "consistency", ["consistency", "claude_review"]), finding("h2", "claude_review"), { ...finding("h3", "persona"), comment: { key: "pr:1", kind: "pr" as const, id: 1, author: "maria" } }] }),
		"`consistency`: 1 hallazgo · `security`: 0 hallazgos · `claude_review`: 2 hallazgos");
	assert.equal(lensTally({ findings: [finding("h1", "consistency")] }), undefined, "una ronda de antes no guardó qué lentes corrieron");
	// La correlación es única por llamada y cumple lo que exige el workflow; el run-name es el que arma el workflow.
	const one = correlationOf(174, 1, "claude_review"), two = correlationOf(174, 1, "claude_review");
	assert.notEqual(one, two); assert.match(one, /^omi-flow-174-r1-claude_review-[0-9a-f]{8}$/); assert.match(one, /^[A-Za-z0-9][A-Za-z0-9_.:-]{15,127}$/);
	assert.equal(runTitle(7, one), `omi-review-v1 PR #7 ${one}`);
});

test("flow_fase4b: el motivo del artefacto sale con un texto fijo por código y los turnos que se pueden mostrar; el artefacto no aporta texto y la identidad manda sobre el motivo", () => {
	const sha = (char: string) => char.repeat(40);
	const expected: Expected = { repo: "test/repo", pr: 100, sha: sha("b"), correlation: "omi-flow-179-r1-claude_review-0123abcd", runId: 9001, attempt: 1 };
	const artifact = (over: Record<string, unknown> = {}) => ({ version: 1, contract: "omi-review-v1", repo: "test/repo", pr: 100, headSha: sha("b"), baseSha: sha("a"), diffBaseSha: sha("a"), workflowSha: sha("a"), materialHash: "f".repeat(64), materialComplete: true, fileCount: 1,
		correlationId: expected.correlation, runId: 9001, runAttempt: 1, state: "error", verdict: "unknown", findings: [], ...over });
	const said = (over: Record<string, unknown>) => { const checked = checkArtifact(artifact(over), expected); return checked.ok ? undefined : checked.reason; };
	// Paridad con el productor: cada código de scripts/review/contract.ts tiene su texto, distinto de los demás, y OMI no conoce otros.
	assert.deepEqual(Object.keys(REASON_TEXT).sort(), [...REVIEW_REASONS].sort()); assert.equal(new Set(Object.values(REASON_TEXT)).size, REVIEW_REASONS.length);
	for (const reason of REVIEW_REASONS) { assert.ok(REASON_TEXT[reason].length > 10); assert.equal(said({ reason }), REASON_TEXT[reason], reason); assert.equal(said({ reason, state: "incomplete" }), REASON_TEXT[reason], reason); }
	const texts: [string, Record<string, unknown>, string][] = [
		["el tope manda aunque num_turns lo supere", { reason: "max_turns", turns: 81, maxTurns: 80 }, `${REASON_TEXT.max_turns} (80 de 80)`],
		["el ejemplo del issue", { reason: "max_turns", turns: 30, maxTurns: 30 }, `${REASON_TEXT.max_turns} (30 de 30)`],
		["max_turns sin turnos muestra el tope", { reason: "max_turns", maxTurns: 80 }, `${REASON_TEXT.max_turns} (80 de 80)`],
		["max_turns sin tope muestra el conteo solo", { reason: "max_turns", turns: 80 }, `${REASON_TEXT.max_turns} (80 turnos)`],
		["max_turns sin números", { reason: "max_turns" }, REASON_TEXT.max_turns],
		["conteo coherente", { reason: "sdk_error", turns: 12, maxTurns: 80 }, `${REASON_TEXT.sdk_error} (12 de 80)`],
		["cero turnos", { reason: "sdk_error", turns: 0, maxTurns: 80 }, `${REASON_TEXT.sdk_error} (0 de 80)`],
		["conteo que supera el tope", { reason: "schema", turns: 90, maxTurns: 80 }, `${REASON_TEXT.schema} (90 turnos)`],
		["un turno", { reason: "aborted", turns: 1 }, `${REASON_TEXT.aborted} (1 turno)`],
		["sin conteo no hay sufijo aunque haya tope", { reason: "aborted", maxTurns: 80 }, REASON_TEXT.aborted],
		["la duración no sale en el comentario", { reason: "aborted", turns: 5, maxTurns: 80, durationSeconds: 612 }, `${REASON_TEXT.aborted} (5 de 80)`],
		// Un recibo de antes no trae motivo: queda el mensaje por `state`.
		["recibo viejo en error", {}, "el review no terminó (state: error)"], ["recibo viejo incompleto", { state: "incomplete" }, "el review no terminó (state: incomplete)"],
		["turnos sin motivo", { turns: 12, maxTurns: 80 }, "el review no terminó (state: error)"],
	];
	for (const [name, over, text] of texts) assert.equal(said(over), text, name);
	// Un review completo vale aunque traiga un motivo suelto: el motivo es de lo que no terminó.
	assert.equal(checkArtifact(artifact({ state: "complete", verdict: "pass", reason: "max_turns", turns: 3 }), expected).ok, true);
	// Una forma que no es de la lista ni de números válidos no vale, y su texto no llega a ningún mensaje.
	for (const over of [{ reason: "texto libre" }, { reason: "ghp_abcdefghijklmnop1234" }, { reason: 5 }, { reason: null }, { turns: -1 }, { turns: 1.5 }, { turns: "12" }, { maxTurns: 0 }, { maxTurns: "80" }, { durationSeconds: -1 }, { reason: "max_turns", turns: Number.MAX_SAFE_INTEGER + 1 }]) assert.match(said(over)!, /^el artefacto no cumple el formato de omi-review-v1$/, JSON.stringify(over));
	// Otro repo, PR, HEAD, correlación, run o intento no aporta el diagnóstico: la identidad manda.
	const foreign: [Record<string, unknown>, RegExp][] = [[{ pr: 7 }, /es del PR #7/], [{ headSha: sha("c") }, /otro commit/], [{ correlationId: "omi-flow-179-r2-claude_review-0123abcd" }, /otra correlación/], [{ repo: "otro/repo" }, /otro repo/], [{ runId: 9002 }, /otro run/], [{ runAttempt: 2 }, /otro run/]];
	for (const [over, reason] of foreign) assert.match(said({ reason: "max_turns", turns: 80, maxTurns: 80, ...over })!, reason);
});

test("flow_fase4b: sólo un lente con path en .github/workflows/ es de workflow; sólo vale en pr", () => {
	const steps = (plan: unknown[]) => [{ id: "disambiguation" }, { id: "plan", lenses: plan }, { id: "implementation" }, { id: "pr", lenses: [{ id: "consistency" }, CLAUDE, { id: "style", path: ".omi/lenses/style.md" }] }];
	const config = parseFlowConfig({ version: 1, steps: steps([{ id: "security" }]) });
	assert.deepEqual(workflowLenses(config.steps.find((step) => step.id === "pr")!), [CLAUDE]);
	assert.deepEqual(workflowLenses(config.steps.find((step) => step.id === "plan")!), []);
	assert.throws(() => parseFlowConfig({ version: 1, steps: steps([CLAUDE]) }), /el lente claude_review es un workflow y por ahora sólo vale en pr/);
});
