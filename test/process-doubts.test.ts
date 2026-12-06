// #115: los frenos fijos de duda antes del PR leen la perilla Dudas. Preguntarte es lo de siempre; decidir solo elige la
// recomendada y lo anota en el PR. Host real, Git temporal, GitHub y KB falsos.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { developmentFixture } from "./helpers/development.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import type { InferenceInput } from "../src/harness/model.ts";
import { ASK_TOOL } from "../src/harness/permissions.ts";
import { autonomyComment } from "../src/harness/autonomy-markdown.ts";

const AUTO = { arranque: "auto", receta: "auto", push_pr: "auto" } as const;
const DECIDE = { dudas: "decidir", rendirse: "frenar", incierta: "frenar" } as const;
const ASK = { dudas: "preguntar", rendirse: "frenar", incierta: "frenar" } as const;
const PHASED = { dudas: "decidir_tras_receta", rendirse: "frenar", incierta: "frenar" } as const;
async function started(t: TestContext, reglas: typeof DECIDE | typeof ASK | typeof PHASED) {
	const f = await developmentFixture(t, { foundations: AUTO, confirmar: [], foundationsExtra: { reglas } }); await f.start(); return f;
}
const exploration = (disposition: "continue" | "needs-info") => ({ references: [{ path: "value.cjs", line: 1, detail: "Valor actual" }], findings: ["Devuelve 1"], approach: "Corregir el valor", missingFoundation: [], dependencies: [], disposition, reason: "No queda claro si el valor esperado es 2 o 3" });
const doubtful: InferenceInput = { id: "I1", kind: "what", question: "¿El valor esperado es 2?", recommended: "Sí, 2", confidence: 60, irreversible: false, references: [] };

for (const [name, reglas] of [["preguntarte", ASK], ["decidir solo", DECIDE]] as const) test(`needs-info de Explorar y umbral de inferencias con Dudas = ${name}`, async t => {
	const f = await started(t, reglas);
	await f.readReference();
	await f.action({ action: "explored", exploration: exploration("needs-info") });
	let state = await f.state();
	if (reglas === ASK) { assert.equal(state.status, "waiting", "un pedido ambiguo espera a la persona"); return; }
	assert.equal(state.status, "active", "decidir solo sigue con la interpretación del agente");
	assert.equal(state.exploration?.disposition, "continue");
	await f.action({ action: "inferences", inferences: [doubtful] });
	state = await f.state();
	assert.equal(state.inferences[0]?.resolution, "assumed", "debajo del umbral toma la recomendada");
	assert.equal(state.status, "active");
	assert.deepEqual(state.version === 2 && state.autonomy?.map(e => e.brake), ["needs-info", "inference"]);
	assert.match(renderWorkflowArtifact(state), /Decisiones que tomó OMI[\s\S]*Pedido ambiguo[\s\S]*Inferencia sin confirmar/, "las dos van en el cuerpo del PR");
});

test("pause del agente con Dudas = decidir solo: no pausa, lo anota y le pide seguir con la recomendada", async t => {
	const f = await started(t, DECIDE);
	const result = await f.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	const state = await f.state();
	assert.notEqual(state.status, "paused");
	assert.match(JSON.stringify(result.content), /No se pausó/);
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "pause");
	const asked = await started(t, ASK);
	await asked.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	assert.equal((await asked.state()).status, "paused", "preguntarte pausa como siempre");
});

test("acuerdo sin cita con Dudas = decidir solo: OMI lo registra sin preguntar, con su cita fija, y no vale como cita del modelo", async t => {
	const f = await started(t, DECIDE); await f.explore(); await f.action({ action: "planned", plan: f.plan() }); await f.action({ action: "approve" });
	const prompts = f.prompts.length;
	await f.action({ action: "agreed", agreement: "La documentación queda fuera del alcance", replan: false });
	const state = await f.state();
	assert.equal(f.prompts.length, prompts, "no le pregunta a la persona");
	assert.equal(state.agreements?.at(-1)?.quote, "Decidido por OMI (Dudas: decidir solo)");
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "agreement");
	// Review #118: el motivo es el de esta cita, no el de la TUI, y no promete una pregunta que con decidir solo no ocurre.
	await assert.rejects(f.action({ action: "agreed", quote: "Decidido por OMI (Dudas: decidir solo)", agreement: "Otra cosa", replan: false }), (error: Error) => {
		assert.equal(error.message, "«Decidido por OMI (Dudas: decidir solo)» la pone OMI cuando registra sola el acuerdo porque Foundations dice Dudas = decidir solo: no vale como cita del chat. Mandá agreed sin quote: OMI le pregunta a la persona en la TUI o, con Dudas = decidir solo, lo registra sola.");
		return true;
	});
});

// Dudas por fase: «Preguntar hasta aprobar la receta, decidir después». Antes de la receta pregunta como siempre;
// con la receta aprobada decide sola, también cuando el agente quiere pausar o preguntar con omi_ask.
type Fixture = Awaited<ReturnType<typeof started>>;
const question = { question: "¿Toco la configuración compartida?", header: "Alcance", multiSelect: false, options: [{ label: "No tocarla", description: "Sólo el valor" }, { label: "Tocarla", description: "Cambia más archivos" }] };
const approved = async (f: Fixture) => { await f.explore(); await f.action({ action: "planned", plan: f.plan() }); await f.action({ action: "approve" }); };
const askCall = async (f: Pick<Fixture, "emit">) => await f.emit("tool_call", { toolName: ASK_TOOL, toolCallId: "ask", input: { questions: [question] } }) as { block?: boolean; reason?: string } | undefined;

test("Dudas = decidir_tras_receta: antes de aprobar la receta, un pedido ambiguo y una inferencia bajo el umbral preguntan", async t => {
	const f = await started(t, PHASED);
	await f.readReference();
	await f.action({ action: "explored", exploration: exploration("needs-info") });
	assert.equal((await f.state()).status, "waiting", "un pedido ambiguo espera a la persona");
	const g = await started(t, PHASED);
	await g.readReference();
	await g.action({ action: "explored", exploration: exploration("continue") });
	await g.action({ action: "inferences", inferences: [doubtful] });
	const state = await g.state();
	assert.equal(state.inferences[0]?.resolution, "pending", "la inferencia se pregunta");
	assert.equal(state.status, "waiting");
	assert.deepEqual(state.version === 2 ? state.autonomy ?? [] : [], [], "nada decidido sola");
});

test("Dudas = decidir_tras_receta: pause antes de la receta pausa; con la receta aprobada no pausa, lo anota y pide seguir", async t => {
	const before = await started(t, PHASED);
	await before.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	assert.equal((await before.state()).status, "paused", "antes de la receta pausa como siempre");
	const f = await started(t, PHASED); await approved(f);
	const result = await f.action({ action: "pause", reason: "No sé si tocar la configuración compartida" });
	const state = await f.state();
	assert.notEqual(state.status, "paused");
	assert.match(JSON.stringify(result.content), /No se pausó/);
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "pause");
});

test("Dudas = decidir_tras_receta: omi_ask funciona antes de aprobar la receta y después se rechaza con el motivo y queda anotado", async t => {
	const f = await started(t, PHASED);
	assert.equal(await askCall(f), undefined, "antes de la receta no se bloquea");
	f.uiControl.questions = () => ["1"];
	const answered = await f.invoke(ASK_TOOL, { questions: [question] });
	assert.equal(answered.details && typeof answered.details === "object" && "status" in answered.details && answered.details.status, "answered");
	await approved(f);
	const blocked = await askCall(f);
	assert.equal(blocked?.block, true);
	assert.match(blocked?.reason ?? "", /No se preguntó/); assert.match(blocked?.reason ?? "", /opción recomendada/);
	const state = await f.state(), entry = state.version === 2 ? state.autonomy?.at(-1) : undefined;
	assert.equal(entry?.brake, "pause"); assert.equal(entry?.rule, "dudas");
	assert.match(entry?.detail ?? "", /¿Toco la configuración compartida\? \(recomendada: No tocarla\)/, "anota la pregunta y la recomendada");
	assert.ok(f.messages.some(m => /OMI decidió sola/.test(m)), "se avisa en la TUI");
});

test("omi_ask rechazado con Dudas = decidir solo: el comentario del PR lista cada pregunta con su recomendada", async t => {
	const f = await started(t, DECIDE);
	const second = { ...question, question: "¿Borro el `cache` viejo?", options: [{ label: "Dejarlo", description: "No cambia nada" }, { label: "Borrarlo", description: "Libera espacio" }] };
	await f.emit("tool_call", { toolName: ASK_TOOL, toolCallId: "ask2", input: { questions: [question, second] } });
	const state = await f.state(), entry = state.version === 2 ? state.autonomy?.at(-1) : undefined;
	assert.ok(entry);
	// Antes iban en una línea unidas por « · »: con varias preguntas el comentario era un renglón largo.
	const comment = autonomyComment(entry).split("\n");
	assert.ok(comment.includes("  - ¿Toco la configuración compartida? (recomendada: No tocarla)"), comment.join("\n"));
	assert.ok(comment.includes("  - ¿Borro el `cache` viejo? (recomendada: Dejarlo)"), "el código de la pregunta se ve como código");
});

test("Dudas = decidir solo: omi_ask se rechaza en toda etapa del trabajo; con preguntarte o sin trabajo, sigue igual", async t => {
	const outside = await developmentFixture(t, { foundations: AUTO, confirmar: [], foundationsExtra: { reglas: DECIDE } });
	assert.equal(await askCall(outside), undefined, "fuera de un trabajo del harness omi_ask sigue igual");
	const f = await started(t, DECIDE);
	assert.equal((await askCall(f))?.block, true, "con decidir solo, también antes de la receta");
	const asked = await started(t, ASK); await approved(asked);
	assert.equal(await askCall(asked), undefined, "preguntarte nunca bloquea omi_ask");
});

test("Dudas = decidir_tras_receta: con la receta aprobada, la guía de omi_workflow y el motivo de pause dicen que decide OMI", async t => {
	const f = await started(t, PHASED);
	assert.match(JSON.stringify((await f.action({ action: "status" })).content), /podés preguntar con omi_ask/, "antes de la receta se pregunta");
	await approved(f);
	const status = JSON.stringify((await f.action({ action: "status" })).content);
	assert.match(status, /Foundations decide las dudas en esta etapa/); assert.doesNotMatch(status, /omi_ask para elegir entre alternativas/);
	const paused = JSON.stringify((await f.action({ action: "pause", reason: "¿Sigo?" })).content);
	assert.match(paused, /No se pausó: Foundations tiene Dudas = preguntar hasta aprobar la receta y decidir después, y la receta ya está aprobada/);
});

// Un blocker de seguridad que no aplica pedía pausar; con Dudas en decidir OMI rechaza la pausa, así que el aviso dice otro camino.
for (const [name, reglas] of [["preguntarte", ASK], ["decidir_tras_receta", PHASED]] as const) test(`blocker de seguridad con Dudas = ${name}: el aviso del lente no contradice el motivo de pause`, async t => {
	const f = await started(t, reglas); await f.explore();
	await f.action({ action: "planned", plan: { ...f.plan(), lenses: ["security"] } }); await f.action({ action: "approve" });
	await f.action({ action: "step", id: "C1" });
	await f.write("test.cjs", 'require("node:assert/strict").equal(require("./value.cjs"), 2);\n'); await f.invoke("omi_workflow_check", { kind: "red", command: "node test.cjs", stepId: "C1" });
	await f.write("value.cjs", "module.exports = 2;\n"); await f.invoke("omi_workflow_check", { kind: "green", command: "node test.cjs", stepId: "C1" });
	await f.invoke("omi_workflow_commit", { stepId: "C1", paths: ["test.cjs", "value.cjs"], message: "fix: devolver 2" });
	f.modelControl.reply = () => JSON.stringify({ verdict: "fail", findings: ["value.cjs:1 · expone un secreto"] });
	const lens = await f.invoke("omi_workflow_lens", { lens: "security" });
	const notice = (JSON.parse((lens.content[0] as { text: string }).text) as { notice?: string }).notice ?? "";
	if (reglas === ASK) { assert.match(notice, /pausá con omi_workflow action:pause y el motivo/); return; }
	assert.doesNotMatch(notice, /pausá/);
	assert.match(notice, /no pauses: Foundations decide las dudas y OMI rechaza la pausa/);
	assert.match(notice, /seguí con retry; al agotar las vueltas decide Al rendirse/);
});

test("Dudas = decidir_tras_receta: un acuerdo sin cita después de aprobar la receta lo registra OMI sin preguntar", async t => {
	const f = await started(t, PHASED); await approved(f);
	const prompts = f.prompts.length;
	await f.action({ action: "agreed", agreement: "La documentación queda fuera del alcance", replan: false });
	assert.equal(f.prompts.length, prompts, "no le pregunta a la persona");
	const state = await f.state();
	assert.equal(state.version === 2 && state.autonomy?.at(-1)?.brake, "agreement");
});
